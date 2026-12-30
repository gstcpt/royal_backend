import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

export interface VpsBackupArchiveResult {
  filePath: string;
  fileName: string;
  format: 'rar' | 'zip';
  cleanup: () => void;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  'dist',
  '.turbo',
  '.cache',
  'tmp',
  'logs',
  'coverage',
  '.nyc_output',
]);

function copyDirFiltered(src: string, dest: string, maxFileBytes = 50 * 1024 * 1024) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    if (/\.(rar|zip|tar\.gz|mp4|webm)$/i.test(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    try {
      if (entry.isDirectory()) {
        copyDirFiltered(srcPath, destPath, maxFileBytes);
      } else if (entry.isFile()) {
        const stat = fs.statSync(srcPath);
        if (stat.size <= maxFileBytes) {
          fs.copyFileSync(srcPath, destPath);
        }
      }
    } catch {
      // Skip unreadable files
    }
  }
}

function collectFilesRecursive(dir: string, baseDir = dir): Array<{ fullPath: string; relPath: string }> {
  const out: Array<{ fullPath: string; relPath: string }> = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      out.push({
        fullPath: full,
        relPath: path.relative(baseDir, full).replace(/\\/g, '/'),
      });
    }
  }
  return out;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipArchiveNode(sourceDir: string, outZipPath: string) {
  const files = collectFilesRecursive(sourceDir);
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const raw = fs.readFileSync(f.fullPath);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const nameBuf = Buffer.from(f.relPath, 'utf8');
    const crc = crc32(raw);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compressed.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localChunks.push(localHdr, nameBuf, compressed);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compressed.length, 20);
    centralHdr.writeUInt32LE(raw.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralChunks.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZipPath, Buffer.concat([...localChunks, centralBuf, eocd]));
}

export async function createFullVpsBackupArchive(prisma: any): Promise<VpsBackupArchiveResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `royal-backup-${stamp}-`));
  const stageDir = path.join(tmpRoot, 'stage');
  const dbDir = path.join(stageDir, 'database');
  const uploadsStageDir = path.join(stageDir, 'uploads');
  const webStageDir = path.join(stageDir, 'website');
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(uploadsStageDir, { recursive: true });
  fs.mkdirSync(webStageDir, { recursive: true });

  // 1. PostgreSQL SQL dump (pg_dump if installed, plus Prisma JSON fallback)
  let sqlDumped = false;
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  if (dbUrl) {
    const sqlPath = path.join(dbDir, 'royal_database.sql');
    const dumpRes = spawnSync('pg_dump', ['--no-owner', '--no-acl', '-F', 'p', '-f', sqlPath, dbUrl], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (dumpRes.status === 0 && fs.existsSync(sqlPath) && fs.statSync(sqlPath).size > 0) {
      sqlDumped = true;
    }
  }

  if (!sqlDumped) {
    const tables: Record<string, any[]> = {};
    const tableKeys = [
      'user',
      'role',
      'customer',
      'category',
      'brand',
      'product',
      'productVariant',
      'productImage',
      'warehouse',
      'stock',
      'stockMovement',
      'order',
      'orderItem',
      'orderStatusHistory',
      'invoice',
      'payment',
      'deliveryCompany',
      'delivery',
      'coupon',
      'pointOfSale',
      'cashRegister',
      'cashRegisterSession',
      'cashMovement',
      'settings',
      'notification',
      'contactSubmission',
      'newsletterSubscriber',
      'review',
    ];
    for (const key of tableKeys) {
      try {
        if (prisma?.[key]?.findMany) {
          tables[key] = await prisma[key].findMany();
        }
      } catch {
        // ignore missing delegate
      }
    }
    fs.writeFileSync(
      path.join(dbDir, 'royal_database_snapshot.json'),
      JSON.stringify({ exportedAt: new Date().toISOString(), tables }, null, 2),
      'utf8',
    );
  }

  // 2. Uploads folder
  const uploadCandidates = [
    process.env.UPLOAD_DIR,
    '/app/uploads',
    '/opt/royal/uploads',
    '/opt/royal/backend/uploads',
    path.resolve(process.cwd(), 'uploads'),
  ].filter(Boolean) as string[];
  for (const cand of uploadCandidates) {
    if (fs.existsSync(cand)) {
      copyDirFiltered(cand, uploadsStageDir);
      break;
    }
  }

  // 3. Website application / schema / config
  const webCandidates = ['/opt/royal', '/app', path.resolve(process.cwd(), '..', '..')];
  for (const cand of webCandidates) {
    if (fs.existsSync(cand)) {
      copyDirFiltered(cand, webStageDir);
      break;
    }
  }

  fs.writeFileSync(
    path.join(stageDir, 'RESTORE_README.txt'),
    [
      `Royal Electro — Backup Complet (${new Date().toISOString()})`,
      `Base SQL: ${sqlDumped ? 'database/royal_database.sql (pg_dump)' : 'database/royal_database_snapshot.json (Prisma snapshot)'}`,
      'Medias uploads: uploads/',
      'Application & Config site web: website/',
    ].join('\r\n'),
    'utf8',
  );

  // 4. Archive with native rar CLI if present on host/container, else WinRAR-compatible ZIP
  const rarCheck = spawnSync('rar', ['-?'], { encoding: 'utf8', timeout: 5000 });
  if (rarCheck.error == null) {
    const rarName = `royal_vps_backup_${stamp}.rar`;
    const rarPath = path.join(tmpRoot, rarName);
    const rarRun = spawnSync('rar', ['a', '-r', '-m3', rarPath, '.'], {
      cwd: stageDir,
      encoding: 'utf8',
      timeout: 300_000,
    });
    if (rarRun.status === 0 && fs.existsSync(rarPath)) {
      return {
        filePath: rarPath,
        fileName: rarName,
        format: 'rar',
        cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
      };
    }
  }

  const zipName = `royal_vps_backup_${stamp}.zip`;
  const zipPath = path.join(tmpRoot, zipName);
  const zipCli = spawnSync('zip', ['-r', '-q', zipPath, '.'], {
    cwd: stageDir,
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (zipCli.status !== 0 || !fs.existsSync(zipPath)) {
    buildZipArchiveNode(stageDir, zipPath);
  }

  return {
    filePath: zipPath,
    fileName: zipName,
    format: 'zip',
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}
