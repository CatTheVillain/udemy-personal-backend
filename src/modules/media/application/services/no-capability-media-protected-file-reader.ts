import type {
  MediaProtectedFileByteInterval,
  MediaProtectedFileDescriptor,
  MediaProtectedFileOpenResult,
  MediaProtectedFileReadCapability,
  MediaProtectedFileReaderPort,
} from '../interfaces/media-protected-file-reader.port';

/**
 * The production default remains closed until a Media-owned implementation can
 * prove that the exact immutable descriptor is safe to serve.
 */
export class NoCapabilityMediaProtectedFileReader implements MediaProtectedFileReaderPort {
  public async inspect(
    descriptor: MediaProtectedFileDescriptor,
  ): Promise<MediaProtectedFileReadCapability> {
    void descriptor;
    return { kind: 'UNAVAILABLE' };
  }

  public async open(
    descriptor: MediaProtectedFileDescriptor,
    interval?: MediaProtectedFileByteInterval,
  ): Promise<MediaProtectedFileOpenResult> {
    void descriptor;
    void interval;
    return { kind: 'UNAVAILABLE' };
  }
}
