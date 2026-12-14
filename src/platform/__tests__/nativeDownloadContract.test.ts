/**
 * Native contract guard for `MnemoDownloadModule.kt`.
 *
 * The coordinator and bridge are pure JS, so Jest cannot execute the Kotlin
 * downloader. Instead this suite pins the invariants in the native source that
 * the JS contract depends on. If someone removes resume, drops the private-dir
 * guard, or stops validating size/SHA-256/ETag natively, these assertions fail
 * and point at the exact Kotlin file — keeping JS tests and the device
 * checklist honest until instrumentation tests (or Robolectric) land.
 */
import * as fs from 'fs';
import * as path from 'path';

const NATIVE_MODULE = path.join(
  __dirname,
  '../../../android/app/src/main/java/com/mnemopocket/MnemoDownloadModule.kt',
);

function source(): string {
  return fs.readFileSync(NATIVE_MODULE, 'utf8');
}

/** Collapse whitespace so assertions do not break on formatting-only edits. */
function compact(text: string): string {
  return text.replace(/\s+/g, ' ');
}

describe('MnemoDownloadModule native contract', () => {
  const kt = source();
  const flat = compact(kt);

  it('stores every byte under the app-private filesDir/models directory', () => {
    expect(flat).toContain('File(reactCtx.filesDir, "models")');
    expect(flat).not.toContain('/data/local/tmp');
    expect(flat).not.toContain('getExternalFilesDir');
    expect(flat).not.toContain('sdcard');
  });

  it('resumes from the partial file with a byte Range and If-Match', () => {
    expect(kt).toContain('PART_SUFFIX = ".part"');
    expect(flat).toContain('setRequestProperty("Range", "bytes=$offset-")');
    expect(flat).toContain(
      'setRequestProperty("If-Match", normalizeEtag(remoteEtag))',
    );
    expect(flat).toContain(
      'var offset = if (partial.exists()) partial.length() else 0L',
    );
    expect(flat).toContain('FileOutputStream(partial, offset > 0)');
  });

  it('restarts from zero when the server ignores Range', () => {
    expect(flat).toContain(
      'if (code == HttpURLConnection.HTTP_OK && offset > 0) { offset = 0',
    );
    expect(flat).toContain('HTTP_PARTIAL && contentRange == null');
    expect(flat).toContain('Server did not confirm the resume range');
  });

  it('rejects a changed remote while resuming', () => {
    expect(flat).toContain(
      'normalizeEtag(serverEtag) != normalizeEtag(remoteEtag)',
    );
    expect(flat).toContain(
      'Remote model changed while resuming; restart the download',
    );
  });

  it('cancels cooperatively through a flag, socket disconnect and thread interrupt', () => {
    expect(flat).toContain('job.canceled = true');
    expect(flat).toContain('job.connection?.disconnect()');
    expect(flat).toContain('job.thread.interrupt()');
    expect(flat).toContain(
      'if (isCanceled(id)) throw CancellationException("Download cancelled")',
    );
    // RN 0.89 has no onCancelled hook; teardown happens in invalidate().
    expect(flat).toContain('override fun invalidate()');
  });

  it('validates size, then SHA-256, then ETag before finalising', () => {
    expect(flat).toContain(
      'if (expected.expectedBytes > 0 && file.length() != expected.expectedBytes) return false',
    );
    expect(flat).toContain('sha256(file) == expected.sha256.lowercase()');
    expect(flat).toContain(
      'normalizeEtag(expected.etag) == normalizeEtag(etag)',
    );
    expect(flat).toContain('MessageDigest.getInstance("SHA-256")');
    expect(flat).toContain(
      'Integrity check failed: size or checksum does not match the model metadata',
    );
    expect(flat).toContain('Model size mismatch: server reports');
  });

  it('only accepts Hugging Face / HF-Mirror HTTPS sources and safe flat file names', () => {
    expect(flat).toContain('url.startsWith("https://huggingface.co/", ignoreCase = true)');
    expect(flat).toContain('url.startsWith("https://hf-mirror.com/", ignoreCase = true)');
    expect(flat).toContain('Only Hugging Face / HF-Mirror HTTPS sources are allowed');
    expect(flat).toContain('Invalid model file name');
    expect(flat).toContain(`name.contains('/')`);
    expect(flat).toContain(`name.contains('\\\\')`);
  });

  it('deletes the final file, partial and metadata together, and hides sidecars from listing', () => {
    expect(flat).toContain('File(dir, base + PART_SUFFIX)');
    expect(flat).toContain('File(dir, base + META_SUFFIX)');
    expect(flat).toContain(
      '!file.name.endsWith(PART_SUFFIX) && !file.name.endsWith(META_SUFFIX)',
    );
    expect(flat).toContain('activeFiles.putIfAbsent(request.fileName, id)');
  });

  it('discards a stale partial instead of keeping a no-op guard', () => {
    expect(flat).not.toMatch(/\/\/ Expected checksum is known; keep the partial/);
    expect(flat).toContain(
      'if (partial.exists() && existingEtag == null && req.etag == null && req.sha256.isNullOrBlank())',
    );
    expect(flat).toContain('Cannot discard stale partial file');
    expect(flat).toContain('meta.delete()');
  });

  it('clamps chunk size into a memory-safe range and defaults to 1 MiB', () => {
    expect(flat).toContain(
      'chunkBytes = options.getInt("chunkBytes").takeIf { it in 64 * 1024..8 * 1024 * 1024 } ?: 1024 * 1024',
    );
  });

  it('streams progress through the MnemoDownloadProgress device event', () => {
    expect(flat).toContain(
      'DeviceEventManagerModule.RCTDeviceEventEmitter::class.java',
    );
    expect(flat).toContain('emit("MnemoDownloadProgress", event)');
    expect(flat).toContain('emit(id, state, "downloading", received, total)');
    expect(flat).toContain(
      'emit(id, state, "done", finalFile.length(), finalFile.length())',
    );
  });
});
