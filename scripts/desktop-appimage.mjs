// Embeds AppImage update metadata (.upd_info ELF section) and generates the
// matching .AppImage.zsync file so AppImageUpdate, AppManager and similar tools
// can detect releases and apply binary delta updates.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const GITHUB_OWNER = 'PapilotAI';
export const GITHUB_REPO = 'papilot';
export const APPIMAGE_HOMEPAGE = 'https://papilot.ai';
export const APPIMAGE_UPDATE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
export const UPD_INFO_SECTION = '.upd_info';

const ARCH_MAP = {
  x64: 'x86_64',
  arm64: 'aarch64',
  ia32: 'i686',
  arm: 'armhf',
};

export function appImageArch(arch = process.arch) {
  return ARCH_MAP[arch] || arch;
}

export function appImageDesktopEntry(arch = process.arch, { revision = process.env.PAPILOT_DESKTOP_REVISION } = {}) {
  const entry = {
    'X-AppImage-Homepage': APPIMAGE_HOMEPAGE,
    'X-AppImage-Name': 'Papilot',
    'X-AppImage-Arch': appImageArch(arch),
  };
  if (!String(revision ?? '').trim()) {
    entry['X-AppImage-UpdateURL'] = APPIMAGE_UPDATE_URL;
  }
  return entry;
}

export function appImageUpdateInfo(artifactPath, { owner = GITHUB_OWNER, repo = GITHUB_REPO, release = 'latest' } = {}) {
  const filename = path.basename(artifactPath);
  const match = /^Papilot-.+(-linux-[^/]+\.AppImage)$/.exec(filename);
  if (!match) {
    throw new Error(`Unexpected AppImage filename "${filename}"; expected Papilot-<version>-linux-<arch>.AppImage.`);
  }
  return `gh-releases-zsync|${owner}|${repo}|${release}|Papilot-*${match[1]}.zsync`;
}

function readExact(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error(`Unexpected EOF reading ${length} bytes at offset ${position}.`);
    }
    offset += bytesRead;
  }
  return buffer;
}

function readUInt(buffer, offset, size, littleEndian) {
  if (size === 2) return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  if (size === 4) return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  if (size === 8) {
    const value = littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`ELF integer overflow at offset ${offset}.`);
    }
    return Number(value);
  }
  throw new Error(`Unsupported integer width ${size}.`);
}

export function findElfSection(filePath, sectionName = UPD_INFO_SECTION) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 64) {
      throw new Error(`${filePath} is too small to be an ELF binary.`);
    }
    const header = readExact(fd, 64, 0);
    if (header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
      throw new Error(`${filePath} is not a valid ELF binary.`);
    }
    const eiClass = header[4];
    const eiData = header[5];
    if (eiClass !== 1 && eiClass !== 2) {
      throw new Error(`Unsupported ELF class ${eiClass} in ${filePath}.`);
    }
    if (eiData !== 1 && eiData !== 2) {
      throw new Error(`Unsupported ELF endianness ${eiData} in ${filePath}.`);
    }
    const is64 = eiClass === 2;
    const le = eiData === 1;
    const shoff = readUInt(header, is64 ? 40 : 32, is64 ? 8 : 4, le);
    const shentsize = readUInt(header, is64 ? 58 : 46, 2, le);
    const shnum = readUInt(header, is64 ? 60 : 48, 2, le);
    const shstrndx = readUInt(header, is64 ? 62 : 50, 2, le);
    const minEntSize = is64 ? 64 : 40;
    if (shoff === 0 || shnum === 0 || shentsize < minEntSize || shstrndx >= shnum) {
      throw new Error(`${filePath} has an invalid ELF section header table.`);
    }
    const shTableBytes = shentsize * shnum;
    if (shoff + shTableBytes > fileSize) {
      throw new Error(`ELF section header table extends past EOF in ${filePath}.`);
    }
    const shTable = readExact(fd, shTableBytes, shoff);
    const readSectionOffset = index => readUInt(shTable, index * shentsize + (is64 ? 24 : 16), is64 ? 8 : 4, le);
    const readSectionSize = index => readUInt(shTable, index * shentsize + (is64 ? 32 : 20), is64 ? 8 : 4, le);

    const shstrOffset = readSectionOffset(shstrndx);
    const shstrSize = readSectionSize(shstrndx);
    if (shstrSize === 0 || shstrSize > 1024 * 1024 || shstrOffset + shstrSize > fileSize) {
      throw new Error(`Invalid ELF section string table in ${filePath}.`);
    }
    const shstr = readExact(fd, shstrSize, shstrOffset);

    for (let i = 0; i < shnum; i += 1) {
      const nameOffset = readUInt(shTable, i * shentsize, 4, le);
      if (nameOffset >= shstr.length) continue;
      let end = nameOffset;
      while (end < shstr.length && shstr[end] !== 0) end += 1;
      const name = shstr.subarray(nameOffset, end).toString('utf8');
      if (name === sectionName) {
        const type = readUInt(shTable, i * shentsize + 4, 4, le);
        const offset = readSectionOffset(i);
        const size = readSectionSize(i);
        if (type === 8 || offset === 0 || size === 0 || offset + size > fileSize) {
          throw new Error(`Invalid ELF section ${sectionName} bounds in ${filePath}.`);
        }
        return { offset, size };
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function readAppImageUpdateInfo(appImagePath) {
  const section = findElfSection(appImagePath, UPD_INFO_SECTION);
  if (!section) {
    throw new Error(`Could not find ELF section ${UPD_INFO_SECTION} in ${appImagePath}.`);
  }
  const fd = fs.openSync(appImagePath, 'r');
  try {
    const raw = readExact(fd, section.size, section.offset);
    const nul = raw.indexOf(0);
    return raw.subarray(0, nul === -1 ? raw.length : nul).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function embedAppImageUpdateInfo(appImagePath, updateInfo) {
  if (typeof updateInfo !== 'string' || !updateInfo.trim()) {
    throw new Error('AppImage update information must be a non-empty string.');
  }
  if (/[\0\r\n]/.test(updateInfo)) {
    throw new Error('AppImage update information must not contain NUL or newline characters.');
  }
  if (!updateInfo.startsWith('gh-releases-zsync|') && !updateInfo.startsWith('zsync|')) {
    throw new Error(`Unsupported AppImage update information transport: "${updateInfo}".`);
  }
  const section = findElfSection(appImagePath, UPD_INFO_SECTION);
  if (!section) {
    throw new Error(`Could not find ELF section ${UPD_INFO_SECTION} in ${appImagePath}.`);
  }
  const encoded = Buffer.from(updateInfo, 'utf8');
  if (encoded.length >= section.size) {
    throw new Error(`AppImage update information (${encoded.length} bytes) exceeds ${UPD_INFO_SECTION} capacity (${section.size - 1} bytes).`);
  }
  const padded = Buffer.alloc(section.size);
  encoded.copy(padded, 0);
  const fd = fs.openSync(appImagePath, 'r+');
  try {
    let written = 0;
    while (written < padded.length) {
      written += fs.writeSync(fd, padded, written, padded.length - written, section.offset + written);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { offset: section.offset, size: section.size, updateInfo };
}

export function generateAppImageZsync(appImagePath, { zsyncmake = 'zsyncmake', zsyncmakeArgs = [] } = {}) {
  const zsyncPath = `${appImagePath}.zsync`;
  const targetName = path.basename(appImagePath);
  fs.rmSync(zsyncPath, { force: true });
  const result = spawnSync(zsyncmake, [...zsyncmakeArgs, '-f', targetName, '-u', targetName, '-o', zsyncPath, appImagePath], { stdio: 'inherit' });
  if (result.error) {
    fs.rmSync(zsyncPath, { force: true });
    if (result.error.code === 'ENOENT') {
      throw new Error(`zsyncmake is required to generate ${path.basename(zsyncPath)}. Install the zsync package (for example: sudo apt-get install zsync) or pass --dir for unpacked builds.`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    fs.rmSync(zsyncPath, { force: true });
    throw new Error(`zsyncmake exited with ${result.status ?? result.signal} for ${targetName}.`);
  }
  if (!fs.existsSync(zsyncPath) || fs.statSync(zsyncPath).size === 0) {
    fs.rmSync(zsyncPath, { force: true });
    throw new Error(`zsyncmake did not produce ${zsyncPath}.`);
  }
  return zsyncPath;
}

export function parseZsyncHeaders(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = Math.min(fs.fstatSync(fd).size, 16384);
    const chunk = readExact(fd, size, 0).toString('latin1');
    const separator = chunk.search(/\r?\n\r?\n/);
    const headerText = separator === -1 ? chunk : chunk.slice(0, separator);
    const headers = {};
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
    return headers;
  } finally {
    fs.closeSync(fd);
  }
}

export function finalizeAppImages(artifactPaths, options = {}) {
  const revision = String(options.revision ?? process.env.PAPILOT_DESKTOP_REVISION ?? '').trim();
  const appImages = (artifactPaths || []).filter(file => typeof file === 'string' && file.endsWith('.AppImage'));
  if (appImages.length === 0) return [];
  // Nightly desktop-dev builds are renamed when uploaded to the rolling
  // desktop-dev prerelease, so only stable builds embed latest zsync info.
  if (revision) {
    for (const appImagePath of appImages) fs.rmSync(`${appImagePath}.zsync`, { force: true });
    return [];
  }

  // Patching .upd_info in place keeps the file size and SquashFS offset intact;
  // zsyncmake and desktop.json hash the finalized AppImage afterward (Papilot
  // does not publish electron-updater metadata or use the appended blockmap).
  const generated = [];
  for (const appImagePath of appImages) {
    const updateInfo = appImageUpdateInfo(appImagePath, options);
    embedAppImageUpdateInfo(appImagePath, updateInfo);
    const zsyncPath = generateAppImageZsync(appImagePath, options);
    generated.push(zsyncPath);
    console.log(`Embedded AppImage update metadata (${updateInfo}) and generated ${path.basename(zsyncPath)}.`);
  }
  return generated;
}
