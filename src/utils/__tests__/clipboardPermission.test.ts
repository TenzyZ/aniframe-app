import { afterEach, describe, expect, it, vi } from 'vitest';
import { readClipboardTextIfAllowed } from '../clipboardPermission';

const readText = vi.fn(async () => 'ANI-7429-K8P2M9XQRT');

function stubPermission(query: () => Promise<{ state: string }>) {
  vi.stubGlobal('navigator', { permissions: { query }, clipboard: { readText } });
}

describe('readClipboardTextIfAllowed', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    readText.mockClear();
  });

  it('reads the clipboard once reading was allowed', async () => {
    stubPermission(async () => ({ state: 'granted' }));
    expect(await readClipboardTextIfAllowed()).toBe('ANI-7429-K8P2M9XQRT');
  });

  it.each(['prompt', 'denied'])('never touches the clipboard while the permission is "%s"', async (state) => {
    stubPermission(async () => ({ state }));
    expect(await readClipboardTextIfAllowed()).toBe('');
    expect(readText).not.toHaveBeenCalled();
  });

  it('stays quiet where the permission is unknown', async () => {
    stubPermission(async () => {
      throw new TypeError('clipboard-read');
    });
    expect(await readClipboardTextIfAllowed()).toBe('');
    expect(readText).not.toHaveBeenCalled();
  });
});
