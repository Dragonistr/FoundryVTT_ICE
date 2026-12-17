const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const EDITABLE_DOCUMENTS = new Set(["Item", "Actor"]);

function safeSegment(segment) {
  return /^[a-zA-Z0-9_-]+$/.test(segment) && !FORBIDDEN_SEGMENTS.has(segment);
}

export function editableFields(documentName, source) {
  if (!EDITABLE_DOCUMENTS.has(documentName)) return [];

  const fields = [{ path: "name", value: source.name }];
  function collect(value, path, depth) {
    if (fields.length >= 180 || depth > 10) return;
    if (Number.isFinite(value) || typeof value === "boolean") {
      fields.push({ path, value });
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, nested] of Object.entries(value)) {
      if (safeSegment(key)) collect(nested, `${path}.${key}`, depth + 1);
    }
  }
  collect(source.system, "system", 0);
  return fields;
}

export function proposalFor(reply, subject) {
  if (reply == null) return null;

  if (reply.action === "draft_macro") {
    const name = cleanName(reply.name);
    const code = typeof reply.code === "string" ? reply.code.trim() : "";
    if (!code || code.length > 16_000) throw new Error("Код макроса пустой или слишком длинный.");
    return { action: reply.action, name, code };
  }

  const copy = reply.action === "copy_item";
  if ((!copy && reply.action !== "edit_document") || !EDITABLE_DOCUMENTS.has(subject?.type)) {
    throw new Error("Для этой операции нужна открытая карточка предмета или персонажа.");
  }
  if (copy && subject.type !== "Item") throw new Error("Создание варианта доступно для предметов.");
  if (!copy && subject.locked) throw new Error("Открой копию из мира, чтобы изменить поля карточки.");
  if (!Array.isArray(reply.changes) || reply.changes.length < 1 || reply.changes.length > 20) {
    throw new Error("Ожидается от 1 до 20 правок за запрос.");
  }

  const allowed = new Map(subject.fields.map(({ path, value }) => [path, value]));
  const changes = [];
  const seen = new Set();
  for (const change of reply.changes) {
    const path = change?.path;
    if (typeof path !== "string" || !path.split(".").every(safeSegment) || !allowed.has(path) || seen.has(path)) {
      throw new Error("Предложено неизвестное или повторяющееся поле карточки.");
    }
    seen.add(path);
    const before = allowed.get(path);
    let after = change.value;
    if (path === "name") after = cleanName(after);
    else if (typeof after !== typeof before || (typeof after === "number" && !Number.isFinite(after))) {
      throw new Error(`Поле ${path} должно сохранить тип значения.`);
    }
    if (!Object.is(before, after)) changes.push({ path, before, after });
  }
  if (!changes.length) throw new Error("Значения в предложении совпадают с текущими.");
  if (copy && !changes.some(({ path }) => path === "name")) {
    throw new Error("У копии предмета должно быть новое название.");
  }
  return { action: reply.action, subject, changes };
}

function cleanName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 160 || /[\u0000-\u001f]/u.test(name)) {
    throw new Error("Название должно быть непустым и содержать не больше 160 символов.");
  }
  return name;
}

export function patchFor(currentSource, proposal) {
  const fields = new Map(editableFields(proposal.subject.type, currentSource).map(({ path, value }) => [path, value]));
  for (const { path, before } of proposal.changes) {
    if (!fields.has(path) || !Object.is(fields.get(path), before)) {
      throw new Error("Карточка изменилась после предпросмотра. Сначала обнови предложение.");
    }
  }
  return Object.fromEntries(proposal.changes.map(({ path, after }) => [path, after]));
}
