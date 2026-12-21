/** Keep booleans raw. The server renders checkbox labels, aliases and row numbers. */
function fieldValues(fields, values, skip, rowSkip) {
  const out = {};
  for (const field of fields) {
    const { name, type } = field;
    if (skip?.[name] || type === "auto" || type === "image") continue;
    const value = values?.[name];
    if (type === "list") {
      const rows = Array.isArray(value) ? value : [];
      out[name] = rows.map((row, index) =>
        fieldValues(field.itemFields, row, rowSkip?.[name]?.[index], rowSkip),
      );
    } else {
      out[name] = type === "bool" ? !!value : String(value ?? "");
    }
  }
  return out;
}

function appendFields(form, slot, imagePrefix) {
  const { fields, values, images, skip = {}, rowSkip = {} } = slot;
  for (const [name, file] of Object.entries(images || {})) {
    if (file && !skip[name]) form.append(imagePrefix + name, file, file.name);
  }
  return { values: fieldValues(fields, values, skip, rowSkip), skip, rowSkip };
}

export function singleFillForm(slot) {
  const form = new FormData();
  form.append("file", slot.file);
  for (const [key, value] of Object.entries(appendFields(form, slot, "image:"))) {
    form.append(key, JSON.stringify(value));
  }
  return form;
}

export function batchFillForm(slots) {
  const form = new FormData();
  const items = slots.map((slot, index) => {
    form.append("templates", slot.file, slot.filename);
    return { filename: slot.filename, ...appendFields(form, slot, `image:${index}:`) };
  });
  form.append("items", JSON.stringify(items));
  return form;
}

/** Never clear inputs on partial success or a response with colliding entries. */
export function isCompleteBatch(data, expected) {
  const results = data?.results;
  if (!data?.zipBase64 || !Array.isArray(results) || results.length !== expected) return false;
  if (!results.every((r) => r?.ok && r.filledName)) return false;
  return new Set(results.map((r) => r.filledName.normalize("NFC").toLowerCase())).size === expected;
}
