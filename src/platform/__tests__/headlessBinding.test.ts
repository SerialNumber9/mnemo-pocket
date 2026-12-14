/**
 * Headless engine binding selection (regression for the Tier 2/3 wrong-model
 * bug).
 *
 * `bindEngineModels(engine, paths, modelsDir, opts)` chooses the file from its
 * **2nd argument** (`paths.foreground ?? paths.background`), not from `opts`,
 * and headless has no foreground model. So the binding passed as that 2nd
 * argument must already point `foreground` at the background GGUF.
 *
 * The broken case is the *normal* one — both files of the tier installed. A
 * Tier 1-only test, or one with only the background file installed, would be
 * green by accident (`resolveEnginePaths` leaves `foreground: null` there, so
 * the `??` fallback picks the right file anyway). Both tiers below therefore
 * install **both** files.
 */
import { TIERS } from '../../core/device/tiers';
import { resolveEnginePaths } from '../engineBinding';
import { headlessBinding, headlessModelFile } from '../headlessDreamTask';

const DEVICE = { gpuAccel: true };

const tier2Files = [TIERS[2].foreground.file, TIERS[2].background.file];
const tier3Files = [TIERS[3].foreground.file, TIERS[3].background.file];

describe('headlessModelFile', () => {
  it('prefers the background file when both are installed (Tier 2)', () => {
    const paths = resolveEnginePaths(tier2Files, TIERS[2]);
    expect(paths.foreground).toBe(TIERS[2].foreground.file);
    expect(paths.background).toBe(TIERS[2].background.file);
    expect(headlessModelFile(paths)).toBe(TIERS[2].background.file);
  });

  it('prefers the background file when both are installed (Tier 3)', () => {
    const paths = resolveEnginePaths(tier3Files, TIERS[3]);
    expect(headlessModelFile(paths)).toBe(TIERS[3].background.file);
  });

  it('falls back to the foreground file when no background file exists', () => {
    const paths = resolveEnginePaths([TIERS[2].foreground.file], TIERS[2]);
    expect(paths.background).toBeNull();
    expect(headlessModelFile(paths)).toBe(TIERS[2].foreground.file);
  });

  it('is null when nothing is installed', () => {
    expect(headlessModelFile(resolveEnginePaths([], TIERS[2]))).toBeNull();
  });
});

describe('headlessBinding', () => {
  it('loads the background GGUF on Tier 2 with both files installed', () => {
    const paths = resolveEnginePaths(tier2Files, TIERS[2]);
    const binding = headlessBinding(paths, DEVICE, TIERS[2]);

    // This is exactly what bindEngineModels reads from its 2nd argument.
    expect(binding.foreground ?? binding.background).toBe(TIERS[2].background.file);
    expect(binding.foreground).toBe(TIERS[2].background.file);
    expect(binding.background).toBe(TIERS[2].background.file);
    // Guard against a regression that passes the original paths as arg 2.
    expect(binding.foreground).not.toBe(TIERS[2].foreground.file);
  });

  it('loads the background GGUF on Tier 3 with both files installed', () => {
    const paths = resolveEnginePaths(tier3Files, TIERS[3]);
    const binding = headlessBinding(paths, DEVICE, TIERS[3]);

    expect(binding.foreground ?? binding.background).toBe(TIERS[3].background.file);
    expect(binding.foreground).toBe(TIERS[3].background.file);
    expect(binding.background).toBe(TIERS[3].background.file);
    expect(binding.foreground).not.toBe(TIERS[3].foreground.file);
  });

  it('uses the shared file on Tier 1', () => {
    const paths = resolveEnginePaths([TIERS[1].foreground.file], TIERS[1]);
    const binding = headlessBinding(paths, DEVICE, TIERS[1]);
    expect(binding.foreground).toBe(TIERS[1].foreground.file);
    expect(binding.background).toBe(TIERS[1].foreground.file);
  });

  it('carries the device/tier options into the same object', () => {
    const paths = resolveEnginePaths(tier2Files, TIERS[2]);
    const binding = headlessBinding(paths, { gpuAccel: false }, TIERS[2]);
    expect(binding.gpu).toBe(false);
    expect(binding.tier).toBe(TIERS[2]);
    expect(binding.deviceTier).toBe(2);
  });

  it('throws when no model is present', () => {
    const paths = resolveEnginePaths([], TIERS[2]);
    expect(() => headlessBinding(paths, DEVICE, TIERS[2])).toThrow();
  });
});
