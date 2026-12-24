// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { nimAssetUrl } from '../../../utils/assetUrl';
import { createEmbeddedFileHost, type EmbeddedFileHostOptions } from '../createEmbeddedFileHost';

describe('createEmbeddedFileHost', () => {
  it('gives an embedded editor a streamable URL for its file', () => {
    const embedPath = '/work/project/clips/demo.mp4';
    const host = createEmbeddedFileHost({ embedPath } as EmbeddedFileHostOptions);

    expect(host.getAssetUrl?.()).toBe(nimAssetUrl(embedPath));
  });
});
