import { isMacWkWebViewRuntime, isWebKitGtkRuntime } from './interfaceScale';
import { t } from '../i18n';

/** `true` in the Tauri desktop app on Linux (WebKitGTK); `false` on Windows, macOS and the web. */
export function isLinuxDesktopApp(): boolean {
  return isWebKitGtkRuntime();
}

/** `true` in the Tauri desktop app on macOS (WKWebView). */
export function isMacDesktopApp(): boolean {
  return isMacWkWebViewRuntime();
}

/**
 * Short name of the graphics API the native canvas engine uses on this desktop, for labels
 * shown before the engine reports its own `backend`: `Vulkan` on Linux, `Metal` on macOS,
 * `DX12` elsewhere.
 */
export function nativeGpuBackendLabel(): 'Vulkan' | 'Metal' | 'DX12' {
  if (isMacDesktopApp()) return 'Metal';
  return isLinuxDesktopApp() ? 'Vulkan' : 'DX12';
}

/** Long form for diagnostics titles and renderer names: `Vulkan` / `Metal` / `DirectX 12`. */
export function nativeGpuApiName(): 'Vulkan' | 'Metal' | 'DirectX 12' {
  if (isMacDesktopApp()) return 'Metal';
  return isLinuxDesktopApp() ? 'Vulkan' : 'DirectX 12';
}

/** Engine fields that identify which shader compiler (if any) the running renderer uses. */
export interface NativeShaderCompilerSource {
  backend?: string;
  shaderCompiler?: string;
}

/**
 * User-facing name of the DX12 shader compiler the running renderer was built with, or `null`
 * when it is not known yet (engine not started, or an engine that does not report it). It
 * reads the engine's reported value only, never the presence of `dxcompiler.dll`, and keeps
 * `auto` as "chosen by the system" because the engine cannot say whether DXC or FXC won.
 */
export function nativeShaderCompilerLabel(
  source: NativeShaderCompilerSource | null | undefined
): string | null {
  switch ((source?.shaderCompiler ?? '').trim().toLowerCase()) {
    case 'dxc':
      return t('DXC (DirectX Shader Compiler)');
    case 'fxc':
      return t('FXC (built-in Windows compiler)');
    case 'auto':
      return t('Automatic (DXC or FXC, chosen by the system)');
    default:
      break;
  }
  const backend = (source?.backend ?? '').trim();
  if (backend.toUpperCase() === 'CPU') return t('Not used (CPU renderer)');
  if (backend && backend.toUpperCase() !== 'DX12') {
    return t('Not applicable ({backend})', { backend });
  }
  return null;
}

/** Untranslated one-line form for copied diagnostics (developers read these). */
export function nativeShaderCompilerDiagnosticsText(
  source: NativeShaderCompilerSource | null | undefined
): string {
  const id = (source?.shaderCompiler ?? '').trim().toLowerCase();
  if (id) return id === 'auto' ? 'auto (DXC or FXC, not reported by wgpu)' : id;
  const backend = (source?.backend ?? '').trim();
  if (backend.toUpperCase() === 'CPU') return 'not used (CPU renderer)';
  if (backend && backend.toUpperCase() !== 'DX12') return `not applicable (${backend})`;
  return 'unknown';
}

/** Toast when Mesh / Puppet / Cage warps are refused in CPU Compatibility Mode. */
export function meshWarpNeedsGpuMessage(): string {
  if (isMacDesktopApp()) return t('Mesh, Puppet and Cage warps need the graphics card (Metal).');
  return isLinuxDesktopApp()
    ? t('Mesh, Puppet and Cage warps need the graphics card (Vulkan). In CPU Compatibility Mode use Free Transform or Perspective.')
    : t('Mesh, Puppet and Cage warps need the graphics card (DirectX 12). In CPU Compatibility Mode use Free Transform or Perspective.');
}

/** Toast when Liquify is refused in CPU Compatibility Mode. */
export function liquifyNeedsGpuMessage(): string {
  if (isMacDesktopApp()) return t('Liquify needs the graphics card (Metal).');
  return isLinuxDesktopApp()
    ? t('Liquify needs the graphics card (Vulkan). It is not available in CPU Compatibility Mode.')
    : t('Liquify needs the graphics card (DirectX 12). It is not available in CPU Compatibility Mode.');
}
