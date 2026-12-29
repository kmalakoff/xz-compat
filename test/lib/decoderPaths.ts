/**
 * Runs a suite once per decoder path, in the same run, regardless of environment:
 * - default: native lzma-native when available (what users get)
 * - pure JS: LZMA_NATIVE_DISABLE=1, which src/native.ts reads on every tryLoadNative() call
 */
export function describeBothDecoderPaths(title: string, define: () => void): void {
  const paths: Array<[string, boolean]> = [
    ['default path', false],
    ['pure JS path', true],
  ];
  for (let i = 0; i < paths.length; i++) {
    const label = paths[i][0];
    const pureJS = paths[i][1];
    describe(`${title} [${label}]`, () => {
      let saved: string | undefined;
      before(() => {
        saved = process.env.LZMA_NATIVE_DISABLE;
        if (pureJS) process.env.LZMA_NATIVE_DISABLE = '1';
        else delete process.env.LZMA_NATIVE_DISABLE;
      });
      after(() => {
        if (saved === undefined) delete process.env.LZMA_NATIVE_DISABLE;
        else process.env.LZMA_NATIVE_DISABLE = saved;
      });
      define();
    });
  }
}
