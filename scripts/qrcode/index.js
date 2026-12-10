'use strict';
/**
 * QR Code 生成入口（byte-only）
 *
 * 内核 vendor 自 qrcode@1.5.4（MIT，作者 Kazuhiko Arase / Ryan Day，见 LICENSE），
 * 只保留 byte 模式路径以避免 dijkstrajs 依赖；dijkstrajs/ 是空 stub。
 *
 * 用法：
 *   const { makeQR } = require('./qr-core');
 *   const { size, data } = makeQR(text, 'M'); // data: Uint8Array，size*size，data[r*size+c]
 */
const QRCodeCore = require('./core/qr-core');
const Mode = require('./core/qr-mode');

/**
 * 生成 QR 矩阵
 * @param {string} text 内容（UTF-8）
 * @param {'L'|'M'|'Q'|'H'} [eccLevel] 纠错级别，默认 M
 * @returns {{ size: number, data: Uint8Array, version: number, maskPattern: number }}
 */
function makeQR(text, eccLevel) {
  const segment = { data: Buffer.from(String(text), 'utf8'), mode: Mode.BYTE };
  const qr = QRCodeCore.create([segment], { errorCorrectionLevel: eccLevel || 'M' });
  return {
    size: qr.modules.size,
    data: qr.modules.data,
    version: qr.version,
    maskPattern: qr.maskPattern,
  };
}

module.exports = { makeQR };
