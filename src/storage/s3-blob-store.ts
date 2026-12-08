// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory stores blobs in files on this machine only.
export function openS3BlobStore(_blobs: unknown, _tenant: unknown): never {
  throw new Error('Mana Memory stores blobs in its state directory, not in S3.');
}
