/**
 * What the engine reads from a Pixi module besides the application: the extension registry its
 * shape pipe goes into, and the texture pool its sample sums. The stand-in draws nothing, so both
 * stay empty.
 */
export const silentPixi = {
  TexturePool: { _buckets: new Map<number, readonly object[]>() },
  ExtensionType: { WebGLPipes: "webgl-pipes", WebGPUPipes: "webgpu-pipes" },
  extensions: { add: (): void => undefined, remove: (): void => undefined }
};
