import { open } from "node:fs/promises";

const VALID_ZIP_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  Buffer.from([0x50, 0x4b, 0x07, 0x08]),
];

export async function hasValidZipSignature(filePath) {
  const fileHandle = await open(filePath, "r");

  try {
    const signatureBuffer = Buffer.alloc(4);

    const { bytesRead } = await fileHandle.read(
      signatureBuffer,
      0,
      signatureBuffer.length,
      0,
    );

    if (bytesRead !== 4) {
      return false;
    }

    return VALID_ZIP_SIGNATURES.some((validSignature) =>
      signatureBuffer.equals(validSignature),
    );
  } finally {
    await fileHandle.close();
  }
}