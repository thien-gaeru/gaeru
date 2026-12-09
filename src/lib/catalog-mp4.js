'use strict';

function hasCatalogVideo(bytes) {
  try {
    let budget = 4096;
    function boxes(start, end) {
      const result = [];
      while (start < end) {
        if (--budget < 0 || end - start < 8) throw Error('Invalid MP4 box');
        const type = bytes.toString('ascii', start + 4, start + 8);
        let size = bytes.readUInt32BE(start);
        let header = 8;
        if (size === 1) {
          if (end - start < 16) throw Error('Invalid MP4 large box');
          size = Number(bytes.readBigUInt64BE(start + 8));
          header = 16;
        }
        if (size === 0) size = end - start;
        if (size < header || size > end - start) throw Error('Invalid MP4 box length');
        result.push({ type, start: start + header, end: start + size });
        start += size;
      }
      return result;
    }
    const children = box => box ? boxes(box.start, box.end) : [];
    const find = (items, type) => items.find(box => box.type === type);
    const top = boxes(0, bytes.length);
    const file = find(top, 'ftyp');
    if (!file || file.end - file.start < 8) return false;
    const media = top.filter(box => box.type === 'mdat' && box.end > box.start);
    return children(find(top, 'moov')).filter(box => box.type === 'trak').some(track => {
      const mdia = children(find(children(track), 'mdia'));
      const handler = find(mdia, 'hdlr');
      if (!handler || handler.end - handler.start < 12 || bytes.toString('ascii', handler.start + 8, handler.start + 12) !== 'vide') return false;
      const table = children(find(children(find(mdia, 'minf')), 'stbl'));
      const description = find(table, 'stsd');
      const samples = find(table, 'stsz');
      const offsets = find(table, 'stco') || find(table, 'co64');
      if (!description || description.end - description.start < 8 || !samples || samples.end - samples.start < 12 || !offsets) return false;
      const sampleSize = bytes.readUInt32BE(samples.start + 4);
      const sampleCount = bytes.readUInt32BE(samples.start + 8);
      if (!sampleCount || (!sampleSize && samples.end - samples.start - 12 < sampleCount * 4)) return false;
      const width = offsets.type === 'co64' ? 8 : 4;
      if (offsets.end - offsets.start < 8 + width) return false;
      const chunks = bytes.readUInt32BE(offsets.start + 4);
      if (!chunks || offsets.end - offsets.start - 8 < chunks * width) return false;
      const firstSize = sampleSize || bytes.readUInt32BE(samples.start + 12);
      const at = offsets.start + 8;
      const firstOffset = width === 8 ? Number(bytes.readBigUInt64BE(at)) : bytes.readUInt32BE(at);
      if (!firstSize || !media.some(box => firstOffset >= box.start && firstOffset + firstSize <= box.end)) return false;
      return boxes(description.start + 8, description.end).some(entry => {
        const configType = { avc1: 'avcC', avc3: 'avcC', av01: 'av1C' }[entry.type];
        if (!configType || entry.end - entry.start < 78) return false;
        const configuration = find(boxes(entry.start + 78, entry.end), configType);
        return configuration && configuration.end - configuration.start >= 4;
      });
    });
  } catch {
    return false;
  }
}

module.exports = { hasCatalogVideo };
