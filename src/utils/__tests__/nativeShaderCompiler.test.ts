import { afterEach, describe, expect, it } from 'vitest';
import {
  getLanguagePreference,
  registerEsDictionary,
  registerJaDictionary,
  setLanguagePreference,
} from '../../i18n';
import { ES_DICTIONARY } from '../../i18n/es';
import { JA_DICTIONARY } from '../../i18n/ja';
import {
  nativeShaderCompilerDiagnosticsText,
  nativeShaderCompilerLabel,
} from '../nativeGpuApi';
import { nativeAdapterHintFromStatus } from '../performanceManager';

registerJaDictionary(JA_DICTIONARY);
registerEsDictionary(ES_DICTIONARY);

const initialLanguage = getLanguagePreference();

describe('effective DX12 shader compiler diagnostics', () => {
  afterEach(() => {
    setLanguagePreference(initialLanguage);
  });

  it('names the compiler the engine reports, keeping Auto honest', () => {
    setLanguagePreference('en');
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'dxc' })).toBe(
      'DXC (DirectX Shader Compiler)'
    );
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'fxc' })).toBe(
      'FXC (built-in Windows compiler)'
    );
    // Auto must not be narrowed to DXC or FXC: the engine cannot tell which one wgpu picked.
    const auto = nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'auto' });
    expect(auto).toBe('Automatic (DXC or FXC, chosen by the system)');
  });

  it('never claims a compiler for the CPU renderer, other APIs or an unstarted engine', () => {
    setLanguagePreference('en');
    expect(nativeShaderCompilerLabel({ backend: 'CPU', shaderCompiler: '' })).toBe(
      'Not used (CPU renderer)'
    );
    expect(nativeShaderCompilerLabel({ backend: 'Vulkan', shaderCompiler: '' })).toBe(
      'Not applicable (Vulkan)'
    );
    expect(nativeShaderCompilerLabel({ backend: 'Metal' })).toBe('Not applicable (Metal)');
    // DX12 default before the renderer reports anything, or an engine without the field.
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: '' })).toBeNull();
    expect(nativeShaderCompilerLabel({ backend: 'DX12' })).toBeNull();
    expect(nativeShaderCompilerLabel(null)).toBeNull();
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'bogus' })).toBeNull();
  });

  it('translates every label into Spanish and Japanese', () => {
    setLanguagePreference('es');
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'dxc' })).toBe(
      'DXC (compilador de shaders de DirectX)'
    );
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'auto' })).toBe(
      'Automático (DXC o FXC, elegido por el sistema)'
    );
    expect(nativeShaderCompilerLabel({ backend: 'CPU' })).toBe('No se usa (renderizador de CPU)');
    expect(nativeShaderCompilerLabel({ backend: 'Vulkan' })).toBe('No aplica (Vulkan)');

    setLanguagePreference('ja');
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'fxc' })).toBe(
      'FXC（Windows 標準のコンパイラー）'
    );
    expect(nativeShaderCompilerLabel({ backend: 'DX12', shaderCompiler: 'auto' })).toBe(
      '自動（DXC または FXC をシステムが選択）'
    );
    expect(nativeShaderCompilerLabel({ backend: 'CPU' })).toBe('未使用（CPUレンダラー）');
    expect(nativeShaderCompilerLabel({ backend: 'Metal' })).toBe('該当なし（Metal）');

    for (const dict of [ES_DICTIONARY, JA_DICTIONARY]) {
      expect(dict['Shader Compiler']).toBeTruthy();
    }
  });

  it('writes plain English compiler lines into copied diagnostics', () => {
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'DX12', shaderCompiler: 'dxc' })).toBe('dxc');
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'DX12', shaderCompiler: 'fxc' })).toBe('fxc');
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'DX12', shaderCompiler: 'auto' })).toContain(
      'not reported'
    );
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'CPU', shaderCompiler: '' })).toBe(
      'not used (CPU renderer)'
    );
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'Vulkan' })).toBe(
      'not applicable (Vulkan)'
    );
    expect(nativeShaderCompilerDiagnosticsText({ backend: 'DX12' })).toBe('unknown');
    expect(nativeShaderCompilerDiagnosticsText(undefined)).toBe('unknown');
  });

  it('carries the engine-reported compiler through the adapter hint after recovery or CPU switch', () => {
    const onGpu = nativeAdapterHintFromStatus({
      active: true,
      adapterName: 'NVIDIA GeForce RTX 3050',
      backend: 'DX12',
      shaderCompiler: 'dxc',
    });
    expect(onGpu?.shaderCompiler).toBe('dxc');
    expect(onGpu?.isSoftware).toBe(false);

    const onCpu = nativeAdapterHintFromStatus({
      active: true,
      adapterName: 'Aniframe CPU Renderer (software compatibility)',
      backend: 'CPU',
      shaderCompiler: '',
    });
    expect(onCpu?.isSoftware).toBe(true);
    expect(nativeShaderCompilerLabel(onCpu)).toBe('Not used (CPU renderer)');
    // Older engine build without the field: nothing is claimed.
    const legacy = nativeAdapterHintFromStatus({ active: true, adapterName: 'RTX', backend: 'DX12' });
    expect(nativeShaderCompilerLabel(legacy)).toBeNull();
  });
});
