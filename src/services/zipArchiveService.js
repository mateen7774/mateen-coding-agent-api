import path from "node:path";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from "node:fs/promises";

const ZIP_LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_VERSION_20 = 20;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_STORE_METHOD = 0;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let index = 0; index < 256; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value =
        value & 1
          ? 0xedb88320 ^ (value >>> 1)
          : value >>> 1;
    }

    table[index] = value >>> 0;
  }

  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;

  for (const byte of buffer) {
    crc =
      CRC32_TABLE[(crc ^ byte) & 0xff] ^
      (crc >>> 8);
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(dateValue) {
  const date =
    dateValue instanceof Date &&
    !Number.isNaN(dateValue.getTime())
      ? dateValue
      : new Date();

  const year = Math.max(1980, date.getFullYear());

  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);

  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);

  return {
    dosTime,
    dosDate,
  };
}

function normaliseArchivePath(relativePath) {
  return String(relativePath ?? "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
}

async function collectFiles(rootPath, { excludeDirectoryNames = [], excludeFileNames = [] } = {}) {
  const root = path.resolve(rootPath);
  const files = [];
  const excludedDirectories = new Set(excludeDirectoryNames.map((name) => String(name).toLowerCase()));
  const excludedFiles = new Set(excludeFileNames.map((name) => String(name).toLowerCase()));

  async function walk(currentPath) {
    const entries =
      await readdir(currentPath, {
        withFileTypes: true,
      });

    entries.sort((first, second) =>
      first.name.localeCompare(second.name),
    );

    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (entry.isDirectory() && excludedDirectories.has(lowerName)) continue;
      if (entry.isFile() && excludedFiles.has(lowerName)) continue;

      const absolutePath =
        path.join(currentPath, entry.name);

      const stats =
        await lstat(absolutePath);

      if (stats.isSymbolicLink()) {
        const error =
          new Error(
            `Symbolic links cannot be included in repaired repository ZIP: ${entry.name}`,
          );

        error.code =
          "ZIP_SYMBOLIC_LINK_REJECTED";

        throw error;
      }

      if (stats.isDirectory()) {
        await walk(absolutePath);
        continue;
      }

      if (!stats.isFile()) {
        continue;
      }

      const relativePath =
        normaliseArchivePath(
          path.relative(root, absolutePath),
        );

      if (!relativePath) {
        continue;
      }

      files.push({
        absolutePath,
        relativePath,
        stats,
      });
    }
  }

  await walk(root);

  return files;
}

function createLocalHeader({
  fileNameBuffer,
  crc,
  size,
  dosTime,
  dosDate,
}) {
  const header =
    Buffer.alloc(30);

  header.writeUInt32LE(
    ZIP_LOCAL_FILE_SIGNATURE,
    0,
  );
  header.writeUInt16LE(
    ZIP_VERSION_20,
    4,
  );
  header.writeUInt16LE(
    ZIP_UTF8_FLAG,
    6,
  );
  header.writeUInt16LE(
    ZIP_STORE_METHOD,
    8,
  );
  header.writeUInt16LE(
    dosTime,
    10,
  );
  header.writeUInt16LE(
    dosDate,
    12,
  );
  header.writeUInt32LE(
    crc,
    14,
  );
  header.writeUInt32LE(
    size,
    18,
  );
  header.writeUInt32LE(
    size,
    22,
  );
  header.writeUInt16LE(
    fileNameBuffer.length,
    26,
  );
  header.writeUInt16LE(
    0,
    28,
  );

  return header;
}

function createCentralHeader({
  fileNameBuffer,
  crc,
  size,
  dosTime,
  dosDate,
  localHeaderOffset,
}) {
  const header =
    Buffer.alloc(46);

  header.writeUInt32LE(
    ZIP_CENTRAL_DIRECTORY_SIGNATURE,
    0,
  );
  header.writeUInt16LE(
    ZIP_VERSION_20,
    4,
  );
  header.writeUInt16LE(
    ZIP_VERSION_20,
    6,
  );
  header.writeUInt16LE(
    ZIP_UTF8_FLAG,
    8,
  );
  header.writeUInt16LE(
    ZIP_STORE_METHOD,
    10,
  );
  header.writeUInt16LE(
    dosTime,
    12,
  );
  header.writeUInt16LE(
    dosDate,
    14,
  );
  header.writeUInt32LE(
    crc,
    16,
  );
  header.writeUInt32LE(
    size,
    20,
  );
  header.writeUInt32LE(
    size,
    24,
  );
  header.writeUInt16LE(
    fileNameBuffer.length,
    28,
  );
  header.writeUInt16LE(
    0,
    30,
  );
  header.writeUInt16LE(
    0,
    32,
  );
  header.writeUInt16LE(
    0,
    34,
  );
  header.writeUInt16LE(
    0,
    36,
  );
  header.writeUInt32LE(
    0,
    38,
  );
  header.writeUInt32LE(
    localHeaderOffset,
    42,
  );

  return header;
}

function createEndRecord({
  entryCount,
  centralDirectorySize,
  centralDirectoryOffset,
}) {
  const record =
    Buffer.alloc(22);

  record.writeUInt32LE(
    ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE,
    0,
  );
  record.writeUInt16LE(0, 4);
  record.writeUInt16LE(0, 6);
  record.writeUInt16LE(
    entryCount,
    8,
  );
  record.writeUInt16LE(
    entryCount,
    10,
  );
  record.writeUInt32LE(
    centralDirectorySize,
    12,
  );
  record.writeUInt32LE(
    centralDirectoryOffset,
    16,
  );
  record.writeUInt16LE(0, 20);

  return record;
}

export async function createZipFromDirectory({
  sourceDirectory,
  outputPath,
  excludeDirectoryNames = [],
  excludeFileNames = [],
}) {
  const absoluteSource =
    path.resolve(sourceDirectory);

  const sourceStats =
    await lstat(absoluteSource)
      .catch(() => null);

  if (
    !sourceStats ||
    !sourceStats.isDirectory() ||
    sourceStats.isSymbolicLink()
  ) {
    const error =
      new Error(
        "Repository source directory is missing or unsafe.",
      );

    error.code =
      "ZIP_SOURCE_DIRECTORY_INVALID";

    throw error;
  }

  const files =
    await collectFiles(
      absoluteSource,
      { excludeDirectoryNames, excludeFileNames },
    );

  if (files.length > 0xffff) {
    const error =
      new Error(
        "Repository contains too many files for ZIP32 output.",
      );

    error.code =
      "ZIP_TOO_MANY_FILES";

    throw error;
  }

  const absoluteOutput =
    path.resolve(outputPath);

  await mkdir(
    path.dirname(absoluteOutput),
    {
      recursive: true,
    },
  );

  const temporaryPath =
    `${absoluteOutput}.temporary`;

  await rm(
    temporaryPath,
    {
      force: true,
    },
  );

  const fileHandle =
    await open(
      temporaryPath,
      "w",
    );

  let offset = 0;
  const centralEntries = [];

  const writeChunk = async (buffer) => {
    await fileHandle.write(
      buffer,
      0,
      buffer.length,
      offset,
    );

    offset += buffer.length;
  };

  try {
    for (const file of files) {
      const data =
        await readFile(
          file.absolutePath,
        );

      if (
        data.length > 0xffffffff
      ) {
        const error =
          new Error(
            `File is too large for ZIP32 output: ${file.relativePath}`,
          );

        error.code =
          "ZIP_FILE_TOO_LARGE";

        throw error;
      }

      const fileNameBuffer =
        Buffer.from(
          file.relativePath,
          "utf8",
        );

      if (
        fileNameBuffer.length >
        0xffff
      ) {
        const error =
          new Error(
            `ZIP entry path is too long: ${file.relativePath}`,
          );

        error.code =
          "ZIP_ENTRY_NAME_TOO_LONG";

        throw error;
      }

      const checksum =
        crc32(data);

      const {
        dosTime,
        dosDate,
      } =
        toDosDateTime(
          file.stats.mtime,
        );

      const localHeaderOffset =
        offset;

      const localHeader =
        createLocalHeader({
          fileNameBuffer,
          crc: checksum,
          size: data.length,
          dosTime,
          dosDate,
        });

      await writeChunk(
        localHeader,
      );
      await writeChunk(
        fileNameBuffer,
      );
      await writeChunk(
        data,
      );

      centralEntries.push({
        fileNameBuffer,
        crc: checksum,
        size: data.length,
        dosTime,
        dosDate,
        localHeaderOffset,
      });
    }

    const centralDirectoryOffset =
      offset;

    for (
      const entry
      of centralEntries
    ) {
      const centralHeader =
        createCentralHeader(
          entry,
        );

      await writeChunk(
        centralHeader,
      );
      await writeChunk(
        entry.fileNameBuffer,
      );
    }

    const centralDirectorySize =
      offset -
      centralDirectoryOffset;

    if (
      centralDirectoryOffset >
        0xffffffff ||
      centralDirectorySize >
        0xffffffff
    ) {
      const error =
        new Error(
          "Repository ZIP exceeds ZIP32 limits.",
        );

      error.code =
        "ZIP_ARCHIVE_TOO_LARGE";

      throw error;
    }

    const endRecord =
      createEndRecord({
        entryCount:
          centralEntries.length,
        centralDirectorySize,
        centralDirectoryOffset,
      });

    await writeChunk(
      endRecord,
    );
  } catch (error) {
    await fileHandle.close();
    await rm(
      temporaryPath,
      {
        force: true,
      },
    );
    throw error;
  }

  await fileHandle.close();

  await rm(
    absoluteOutput,
    {
      force: true,
    },
  );

  await rename(
    temporaryPath,
    absoluteOutput,
  );

  const outputStats =
    await lstat(
      absoluteOutput,
    );

  return {
    outputPath:
      absoluteOutput,
    fileCount:
      files.length,
    sizeBytes:
      outputStats.size,
  };
}
