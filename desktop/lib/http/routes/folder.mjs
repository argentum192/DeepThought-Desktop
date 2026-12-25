import path from 'node:path';
import { isWindowsAbsolutePath, sameFolder } from '../../paths.mjs';
import { listScannedFolder, readFolderImage, formatDisplayPath } from '../../folder-service.mjs';
import { readJsonBody, sendJson } from '../io.mjs';

export function registerFolderRoutes(router, { store, folderPicker }) {
  router.on('GET', '/api/folder/files', async (req, res, url) => {
    const config = await store.loadConfig();
    const targetPath = (url.searchParams.get('path') || config.scanner?.folderPath || '').trim();
    const sortOrder = url.searchParams.get('sort') || config.scanner?.sortOrder || 'name-asc';
    if (!targetPath) {
      return sendJson(res, 200, {
        configured: false,
        missing: false,
        folderPath: '',
        displayPath: '',
        folderName: '',
        sortOrder,
        totalCount: 0,
        unsupportedCount: 0,
        files: [],
      });
    }
    if (!isWindowsAbsolutePath(targetPath)) {
      return sendJson(res, 200, {
        configured: true,
        missing: true,
        legacyPathInvalid: true,
        error: '检测到旧版残留或非 Windows 路径配置，请重新选择原来的 Windows 扫描文件夹。',
        folderPath: targetPath,
        displayPath: formatDisplayPath(targetPath),
        folderName: path.basename(targetPath) || targetPath,
        sortOrder,
        totalCount: 0,
        unsupportedCount: 0,
        files: [],
      });
    }
    try {
      const listing = await listScannedFolder(targetPath, { sortOrder });
      return sendJson(res, 200, { configured: true, missing: false, ...listing });
    } catch (err) {
      return sendJson(res, 200, {
        configured: true,
        missing: true,
        error: err.message,
        folderPath: targetPath,
        displayPath: formatDisplayPath(targetPath),
        folderName: path.basename(targetPath) || targetPath,
        sortOrder,
        totalCount: 0,
        unsupportedCount: 0,
        files: [],
      });
    }
  });

  router.on('POST', '/api/folder/select', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const sortOrder = body.sortOrder || config.scanner?.sortOrder || 'name-asc';
    const listing = await listScannedFolder(body.folderPath, { sortOrder });
    const saved = await store.saveConfig({
      scanner: {
        folderPath: listing.displayPath,
        sortOrder: listing.sortOrder,
      },
    });
    return sendJson(res, 200, {
      ok: true,
      config: store.publicConfig(saved),
      folder: { configured: true, missing: false, ...listing },
    });
  });

  router.on('POST', '/api/folder/pick', async (req, res) => {
    const config = await store.loadConfig();
    const picked = await folderPicker({ initialPath: config.scanner?.folderPath || '' });
    if (picked?.cancelled || !picked?.path) {
      return sendJson(res, 200, { ok: true, cancelled: true });
    }
    const sortOrder = config.scanner?.sortOrder || 'name-asc';
    const listing = await listScannedFolder(picked.path, { sortOrder });
    const saved = await store.saveConfig({
      scanner: {
        folderPath: listing.displayPath,
        sortOrder: listing.sortOrder,
      },
    });
    return sendJson(res, 200, {
      ok: true,
      cancelled: false,
      config: store.publicConfig(saved),
      folder: { configured: true, missing: false, ...listing },
    });
  });

  router.on('GET', '/api/folder/image', async (req, res, url) => {
    const config = await store.loadConfig();
    const folderPath = config.scanner?.folderPath || '';
    if (!folderPath) {
      return sendJson(res, 400, { error: '尚未配置扫描仪输出文件夹' });
    }
    const name = url.searchParams.get('name') || '';
    if (url.searchParams.has('folder') && !sameFolder(url.searchParams.get('folder'), folderPath)) {
      return sendJson(res, 409, { error: '扫描目录已切换，请刷新列表' });
    }
    const img = await readFolderImage(folderPath, name);
    if (url.searchParams.has('mtime') && Number(url.searchParams.get('mtime')) !== img.mtimeMs) {
      return sendJson(res, 409, { error: '原图已更新，请刷新列表' });
    }
    res.writeHead(200, {
      'Content-Type': img.mimeType,
      'Content-Length': String(img.bytes.length),
      'Cache-Control': 'no-cache',
    });
    return res.end(img.bytes);
  });
}
