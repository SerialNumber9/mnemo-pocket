package com.mnemopocket

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.max

/**
 * User-triggered GGUF downloader. All bytes stay in Context.filesDir/models;
 * no temporary world-readable paths are used. Downloads are chunked to keep
 * Hermes/JS memory bounded, and can be resumed from the partial file offset.
 */
class MnemoDownloadModule(private val reactCtx: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactCtx) {

  override fun getName(): String = "MnemoDownload"

  private val jobs = ConcurrentHashMap<String, Job>()
  private val activeFiles = ConcurrentHashMap<String, String>()
  @Volatile private var pendingImportPromise: Promise? = null
  @Volatile private var pendingDocPromise: Promise? = null

  private val activityListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode == REQUEST_IMPORT_GGUF) {
        val promise = pendingImportPromise ?: return
        pendingImportPromise = null
        if (resultCode != Activity.RESULT_OK || data?.data == null) {
          promise.resolve(null)
          return
        }
        val uri = data.data!!
        Thread({ copyUriToModels(uri, promise) }, "mnemo-import-gguf").start()
        return
      }
      if (requestCode == REQUEST_PICK_TEXT_DOC) {
        val promise = pendingDocPromise ?: return
        pendingDocPromise = null
        if (resultCode != Activity.RESULT_OK || data?.data == null) {
          promise.resolve(null)
          return
        }
        val uri = data.data!!
        Thread({ readTextDocFromUri(uri, promise) }, "mnemo-read-doc").start()
      }
    }
  }

  override fun initialize() {
    super.initialize()
    reactCtx.addActivityEventListener(activityListener)
  }

  private class Job(val thread: Thread) {
    @Volatile var canceled: Boolean = false
    @Volatile var connection: HttpURLConnection? = null
  }

  private data class DownloadRequest(
    val url: String,
    val fileName: String,
    val expectedBytes: Long,
    val sha256: String?,
    val etag: String?,
    val chunkBytes: Int,
  )

  @ReactMethod
  fun prepareModelsDir(promise: Promise) {
    try {
      promise.resolve(modelsDir().absolutePath)
    } catch (e: Exception) {
      promise.reject("MODELS_DIR_ERR", e)
    }
  }

  @ReactMethod
  fun listModels(promise: Promise) {
    try {
      val array = Arguments.createArray()
      val dir = modelsDir()
      if (dir.exists()) {
        dir.listFiles()?.sortedBy { it.name }?.forEach { file ->
          if (file.isFile && !file.name.endsWith(PART_SUFFIX) && !file.name.endsWith(META_SUFFIX)) {
            array.pushMap(fileInfo(file))
          }
        }
      }
      promise.resolve(array)
    } catch (e: Exception) {
      promise.reject("LIST_MODELS_ERR", e)
    }
  }

  @ReactMethod
  fun download(options: ReadableMap, promise: Promise) {
    val request = try {
      parseRequest(options)
    } catch (e: Exception) {
      promise.reject("DOWNLOAD_ARG_ERR", e)
      return
    }
    val id = UUID.randomUUID().toString()
    val existing = activeFiles.putIfAbsent(request.fileName, id)
    if (existing != null) {
      promise.resolve(Arguments.createMap().apply {
        putString("downloadId", existing)
        putString("modelId", options.getString("modelId"))
        putString("status", "downloading")
        putDouble("receivedBytes", 0.0)
        putDouble("totalBytes", request.expectedBytes.toDouble())
      })
      return
    }
    val state = Arguments.createMap().apply {
      putString("downloadId", id)
      putString("modelId", options.getString("modelId"))
    }
    val thread = Thread {
      try {
        performDownload(id, request, state)
        promise.resolve(state)
      } catch (e: CancellationException) {
        promise.reject("DOWNLOAD_CANCELLED", e.message ?: "Download cancelled")
      } catch (e: InterruptedIOException) {
        promise.reject("DOWNLOAD_CANCELLED", "Download cancelled")
      } catch (e: Exception) {
        promise.reject("DOWNLOAD_ERR", e)
      } finally {
        jobs.remove(id)
        activeFiles.remove(request.fileName, id)
      }
    }
    thread.isDaemon = true
    jobs[id] = Job(thread)
    thread.start()
  }

  @ReactMethod
  fun cancel(downloadId: String, promise: Promise) {
    jobs[downloadId]?.let { job ->
      job.canceled = true
      job.connection?.disconnect()
      job.thread.interrupt()
    }
    promise.resolve(true)
  }

  @ReactMethod
  fun deleteModel(fileName: String, promise: Promise) {
    try {
      val base = safeFileName(fileName)
      val dir = modelsDir()
      val files = listOf(File(dir, base), File(dir, base + PART_SUFFIX), File(dir, base + META_SUFFIX))
      files.forEach { if (it.exists() && !it.delete()) throw IOException("Cannot delete ${it.name}") }
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("DELETE_MODEL_ERR", e)
    }
  }

  // RN 0.89 removed the legacy onCatalystInstanceDestroy/onCancelled hooks;
  // teardown goes through BaseJavaModule.invalidate(). Cancel every in-flight
  // download so a dying bridge does not leave threads writing to files.
  override fun invalidate() {
    reactCtx.removeActivityEventListener(activityListener)
    pendingImportPromise?.reject("IMPORT_CANCELLED", "Module invalidated")
    pendingImportPromise = null
    pendingDocPromise?.reject("DOC_CANCELLED", "Module invalidated")
    pendingDocPromise = null
    jobs.values.forEach { job ->
      job.canceled = true
      job.connection?.disconnect()
      job.thread.interrupt()
    }
    super.invalidate()
  }

  private fun parseRequest(options: ReadableMap): DownloadRequest {
    val url = options.getString("url") ?: throw IllegalArgumentException("url is required")
    val allowed =
      url.startsWith("https://huggingface.co/", ignoreCase = true) ||
        url.startsWith("https://hf-mirror.com/", ignoreCase = true)
    if (!allowed) {
      throw IllegalArgumentException("Only Hugging Face / HF-Mirror HTTPS sources are allowed")
    }
    val fileName = safeFileName(options.getString("fileName") ?: throw IllegalArgumentException("fileName is required"))
    return DownloadRequest(
      url = url,
      fileName = fileName,
      expectedBytes = options.getDouble("expectedBytes").toLong(),
      sha256 = options.getString("sha256")?.takeIf { it.matches(Regex("(?i)[0-9a-f]{64}")) },
      etag = options.getString("etag")?.takeIf { it.isNotBlank() },
      chunkBytes = options.getInt("chunkBytes").takeIf { it in 64 * 1024..8 * 1024 * 1024 } ?: 1024 * 1024,
    )
  }

  private fun performDownload(id: String, req: DownloadRequest, state: WritableMap) {
    val dir = modelsDir()
    if (!dir.exists() && !dir.mkdirs()) throw IOException("Cannot create models directory")
    val finalFile = File(dir, req.fileName)
    val partial = File(dir, req.fileName + PART_SUFFIX)
    val meta = File(dir, req.fileName + META_SUFFIX)
    val existingEtag = readMeta(meta)?.takeIf { it.url == req.url }?.etag

    if (finalFile.exists() && finalFile.length() > 0 && validateFile(finalFile, req)) {
      emit(id, state, "done", finalFile.length(), finalFile.length())
      return
    }

    // A stale partial whose source/etag no longer matches is discarded instead of appended.
    // Without a matching meta etag, a request etag or an expected checksum there is
    // nothing that can vouch for the bytes already on disk, so restart from zero.
    if (partial.exists() && existingEtag == null && req.etag == null && req.sha256.isNullOrBlank()) {
      if (!partial.delete()) throw IOException("Cannot discard stale partial file")
      meta.delete()
    }

    var offset = if (partial.exists()) partial.length() else 0L
    if (offset > 0 && !partial.exists()) offset = 0
    var expected = req.expectedBytes
    var remoteEtag = req.etag ?: existingEtag
    var connection: HttpURLConnection? = null

    try {
      connection = URL(req.url).openConnection() as HttpURLConnection
      jobs[id]?.connection = connection
      connection.connectTimeout = 20_000
      connection.readTimeout = 60_000
      connection.instanceFollowRedirects = true
      connection.setRequestProperty("User-Agent", "MnemoPocket/1.0")
      if (offset > 0) connection.setRequestProperty("Range", "bytes=$offset-")
      if (!remoteEtag.isNullOrBlank()) connection.setRequestProperty("If-Match", normalizeEtag(remoteEtag))

      val code = connection.responseCode
      if (code !in 200..299) throw IOException("Download failed with HTTP $code")
      val contentLength = connection.contentLength.toLong().let { if (it > 0) it else 0L }
      val contentRange = connection.getHeaderField("Content-Range")
      if (code == HttpURLConnection.HTTP_PARTIAL && contentRange == null) {
        throw IOException("Server did not confirm the resume range")
      }
      val total = when {
        code == HttpURLConnection.HTTP_PARTIAL && contentRange != null ->
          contentRange.substringAfterLast('/').let { if (it == "*") -1L else it.toLongOrNull() }
            ?: max(expected, offset + contentLength)
        contentLength > 0 -> offset + contentLength
        else -> max(expected, offset)
      }
      if (total > 0 && expected <= 0) expected = total
      if (offset == 0L && expected > 0 && total > 0 && total != expected) {
        throw IOException("Model size mismatch: server reports $total bytes, expected $expected")
      }
      if (code == HttpURLConnection.HTTP_OK && offset > 0) {
        offset = 0 // Server ignored Range; restart from scratch.
      }
      val expectedForValidation = req.copy(expectedBytes = if (total > 0) total else req.expectedBytes)
      val serverEtag = connection.getHeaderField("ETag")?.takeIf { it.isNotBlank() }
      if (serverEtag != null) remoteEtag = serverEtag
      if (offset > 0 && serverEtag != null && remoteEtag != null &&
        normalizeEtag(serverEtag) != normalizeEtag(remoteEtag)
      ) {
        throw IOException("Remote model changed while resuming; restart the download")
      }

      FileOutputStream(partial, offset > 0).use { out ->
        connection.inputStream.use { input ->
          val buffer = ByteArray(req.chunkBytes)
          var received = offset
          var read: Int
          while (input.read(buffer).also { read = it } >= 0) {
            if (isCanceled(id)) throw CancellationException("Download cancelled")
            if (read > 0) {
              out.write(buffer, 0, read)
              received += read
              emit(id, state, "downloading", received, total)
            }
          }
          out.flush()
        }
      }

      if (!validateFile(partial, expectedForValidation, remoteEtag)) {
        throw IOException("Integrity check failed: size or checksum does not match the model metadata")
      }
      rename(partial, finalFile)
      writeMeta(meta, req.url, remoteEtag, finalFile.length())
      emit(id, state, "done", finalFile.length(), finalFile.length())
    } finally {
      connection?.disconnect()
      jobs.remove(id)
    }
  }

  private data class RequestMeta(val url: String, val etag: String?)

  private fun validateFile(file: File, expected: DownloadRequest, etag: String? = null): Boolean {
    if (file.length() <= 0) return false
    if (expected.expectedBytes > 0 && file.length() != expected.expectedBytes) return false
    if (!expected.sha256.isNullOrBlank()) return sha256(file) == expected.sha256.lowercase()
    // ETag is only a weak identity check; exact size is the mandatory baseline.
    if (!expected.etag.isNullOrBlank() && etag != null) {
      return normalizeEtag(expected.etag) == normalizeEtag(etag)
    }
    return true
  }

  private fun sha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    RandomAccessFile(file, "r").use { raf ->
      val buffer = ByteArray(1024 * 1024)
      var read: Int
      while (raf.read(buffer).also { read = it } >= 0) {
        if (read > 0) digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun normalizeEtag(etag: String): String = etag.trim().trim('"').lowercase()

  private fun readMeta(file: File): RequestMeta? {
    if (!file.exists()) return null
    val lines = file.readLines()
    if (lines.size < 2) return null
    return RequestMeta(lines[0], lines[1])
  }

  private fun writeMeta(file: File, url: String, etag: String?, length: Long) {
    file.writeText(listOf(url, etag ?: "", length.toString()).joinToString("\n"))
  }

  private fun rename(from: File, to: File) {
    if (to.exists() && !to.delete()) throw IOException("Cannot replace existing model file")
    if (!from.renameTo(to)) throw IOException("Cannot finalize downloaded model file")
  }

  private fun emit(id: String, state: WritableMap, status: String, received: Long, total: Long) {
    if (isCanceled(id)) throw CancellationException("Download cancelled")
    val event = Arguments.createMap().apply {
      putString("downloadId", id)
      putString("modelId", state.getString("modelId"))
      putString("status", status)
      putDouble("receivedBytes", received.toDouble())
      putDouble("totalBytes", total.toDouble())
    }
    reactCtx
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      ?.emit("MnemoDownloadProgress", event)
  }

  private fun isCanceled(id: String): Boolean = jobs[id]?.canceled ?: true

  private fun fileInfo(file: File): WritableMap = Arguments.createMap().apply {
    putString("fileName", file.name)
    putString("modelId", file.name.removeSuffix(".gguf"))
    putDouble("size", file.length().toDouble())
    putDouble("modifiedAt", file.lastModified().toDouble())
  }

  private fun modelsDir(): File = File(reactCtx.filesDir, "models")

  private fun safeFileName(name: String): String {
    if (name.isBlank() || name.contains('/') || name.contains('\\') || name == "." || name == "..") {
      throw IllegalArgumentException("Invalid model file name")
    }
    return name
  }

  @ReactMethod
  fun importLocalGguf(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "当前界面不可用，无法打开文件选择器")
      return
    }
    if (pendingImportPromise != null) {
      promise.reject("IMPORT_BUSY", "已有正在进行的模型导入")
      return
    }
    pendingImportPromise = promise
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
      }
      activity.startActivityForResult(intent, REQUEST_IMPORT_GGUF)
    } catch (e: Exception) {
      pendingImportPromise = null
      promise.reject("IMPORT_LAUNCH_ERR", e)
    }
  }

  private fun copyUriToModels(uri: Uri, promise: Promise) {
    try {
      val displayName = resolveDisplayName(uri)
      if (!displayName.lowercase().endsWith(".gguf")) {
        promise.reject("INVALID_GGUF", "仅支持导入 .gguf 格式的模型文件")
        return
      }
      val cleanName = safeFileName(displayName.replace('/', '_').replace('\\', '_'))
      val dir = modelsDir().apply { mkdirs() }
      val dest = File(dir, cleanName)
      val part = File(dir, "$cleanName$PART_SUFFIX")
      reactCtx.contentResolver.openInputStream(uri)?.use { input ->
        FileOutputStream(part).use { output ->
          val buf = ByteArray(1024 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            output.write(buf, 0, n)
          }
          output.fd.sync()
        }
      } ?: throw IOException("无法读取所选文件")
      if (dest.exists()) dest.delete()
      if (!part.renameTo(dest)) {
        part.delete()
        throw IOException("保存导入模型失败")
      }
      promise.resolve(fileInfo(dest))
    } catch (e: Exception) {
      promise.reject("IMPORT_ERR", e.message ?: "导入模型失败", e)
    }
  }

  private fun resolveDisplayName(uri: Uri): String {
    reactCtx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) {
        val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (idx >= 0) {
          val name = c.getString(idx)
          if (!name.isNullOrBlank()) return name
        }
      }
    }
    return uri.lastPathSegment?.substringAfterLast('/') ?: "custom-${System.currentTimeMillis()}.gguf"
  }

  @ReactMethod
  fun pickTextDocument(promise: Promise) {
    val activity = reactCtx.currentActivity
    if (activity == null) {
      promise.reject("NO_ACTIVITY", "当前界面不可用，无法打开文档选择器")
      return
    }
    if (pendingDocPromise != null) {
      promise.reject("DOC_BUSY", "已有正在进行的文档读取")
      return
    }
    pendingDocPromise = promise
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("text/plain", "text/markdown", "application/json", "text/*"))
      }
      activity.startActivityForResult(intent, REQUEST_PICK_TEXT_DOC)
    } catch (e: Exception) {
      pendingDocPromise = null
      promise.reject("DOC_LAUNCH_ERR", e)
    }
  }

  private fun readTextDocFromUri(uri: Uri, promise: Promise) {
    try {
      val name = resolveDisplayName(uri)
      val bytes = reactCtx.contentResolver.openInputStream(uri)?.use { input ->
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (total < MAX_TEXT_DOC_BYTES) {
          val n = input.read(buf, 0, minOf(buf.size, MAX_TEXT_DOC_BYTES - total))
          if (n < 0) break
          out.write(buf, 0, n)
          total += n
        }
        out.toByteArray()
      } ?: throw IOException("无法读取所选文档")
      val map = Arguments.createMap().apply {
        putString("fileName", name)
        putString("content", String(bytes, Charsets.UTF_8))
      }
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("DOC_READ_ERR", e.message ?: "读取文档失败", e)
    }
  }

  private class CancellationException(message: String) : IOException(message)

  companion object {
    private const val PART_SUFFIX = ".part"
    private const val META_SUFFIX = ".meta"
    private const val REQUEST_IMPORT_GGUF = 9412
    private const val REQUEST_PICK_TEXT_DOC = 9413
    private const val MAX_TEXT_DOC_BYTES = 256 * 1024
  }
}
