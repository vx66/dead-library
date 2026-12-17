const { HttpError } = require('./errors');

function text(value, name, maximum, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, `${name} es obligatorio`);
    return '';
  }
  if (typeof value !== 'string' || value.length > maximum || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new HttpError(400, `${name} no es válido`);
  }
  const result = value.trim();
  if (required && !result) throw new HttpError(400, `${name} es obligatorio`);
  return result;
}

function workData(body, database) {
  const title = text(body.title, 'El título', 300, true);
  const author = text(body.author, 'El autor', 200, true);
  const description = text(body.description, 'La descripción', 20000);
  const category = text(body.category, 'La categoría', 80) || null;
  if (category && !database.get('SELECT id FROM categories WHERE name = ?', [category])) throw new HttpError(400, 'Selecciona una categoría existente');
  const yearText = text(body.year, 'El año', 6);
  if (yearText && !/^-?\d{1,4}$/.test(yearText)) throw new HttpError(400, 'El año no es válido');
  return [title, author, yearText ? Number(yearText) : null, category, description];
}

function validateId(req, res, next, value) {
  if (!/^[1-9]\d{0,14}$/.test(value) || !Number.isSafeInteger(Number(value))) return next(new HttpError(404, 'Registro no encontrado'));
  next();
}

function externalLinks(value, { allowIds = false } = {}) {
  if (value === undefined) return [];
  let links;
  try { links = typeof value === 'string' ? JSON.parse(value) : value; }
  catch (_) { throw new HttpError(400, 'Los enlaces externos no tienen un formato válido'); }
  if (!Array.isArray(links) || links.length > 50) throw new HttpError(400, 'Puedes definir hasta 50 enlaces externos por obra');
  const ids = new Set();
  return links.map(link => {
    if (!link || typeof link !== 'object' || Array.isArray(link)) throw new HttpError(400, 'Enlace externo no válido');
    const label = text(link.label, 'El título de la descarga', 100, true);
    if (/[\r\n\t]/.test(label)) throw new HttpError(400, 'El título de la descarga debe estar en una sola línea');
    const input = text(link.url, 'La URL de descarga', 2048, true);
    if (!/^https?:\/\//i.test(input) || /[\s\\]/u.test(input)) throw new HttpError(400, 'Utiliza un enlace completo HTTP o HTTPS');
    let url;
    try { url = new URL(input); } catch (_) { throw new HttpError(400, 'La URL de descarga no es válida'); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.href.length > 2048) {
      throw new HttpError(400, 'La URL debe ser HTTP o HTTPS y no incluir credenciales');
    }
    let id;
    if (link.id !== undefined) {
      if (!allowIds || !Number.isSafeInteger(link.id) || link.id < 1 || ids.has(link.id)) throw new HttpError(400, 'Identificador de enlace no válido');
      id = link.id;
      ids.add(id);
    }
    return { ...(id ? { id } : {}), label, url: url.href };
  });
}

module.exports = { text, workData, validateId, externalLinks };
