import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { applyCatalog, needsCatalog, register, template } from "../src/i18n.ts";
import "../src/updates.ts";
import "../src/presence.ts";
import "../src/editor.ts";
import "../src/timeline.ts";
import "../src/drafts.ts";
import "../src/notifications.ts";
import "../src/inbox.ts";
import "../src/list.ts";
import "../src/unread.ts";

test("a catalog replaces English for other languages, French stays", () => {
  const t = register("test.ns", {
    fr: { hello: (n: string) => `Bonjour ${n}`, title: "Titre", list: ["a"] },
    en: { hello: (n: string) => `Hello ${n}`, title: "Title", list: ["a"], nested: { x: "X" } },
  });
  assert.deepEqual((template()["test.ns"] as any).hello, "Hello {0}");
  applyCatalog({ "test.ns": { hello: "Hallo {0}!", title: "Titel", list: ["b"], nested: { x: "Y" }, unknown: "ignored" }, other: { a: 1 } });
  assert.equal(t.en.hello("Anna"), "Hallo Anna!");
  assert.equal(t.en.title, "Titel");
  assert.deepEqual(t.en.list, ["b"]);
  assert.equal(t.en.nested.x, "Y");
  assert.equal((t.en as any).unknown, undefined, "only known texts");
  assert.equal(t.fr.hello("Anna"), "Bonjour Anna", "built-in French untouched");
});

test("a catalog only replaces the tables' own texts, never Object.prototype", () => {
  const toString = Object.prototype.toString;
  const t = register("test.proto", { fr: { title: "Titre" }, en: { title: "Title" } });
  try {
    // As JSON.parse gives it: "__proto__" is then an own key of the catalog.
    applyCatalog(JSON.parse('{"test.proto": {"__proto__": {"toString": "polluted"}, "toString": "x", "title": "Titel"}}'));
    assert.equal(Object.prototype.toString, toString, "Object.prototype untouched");
    assert.equal(Object.prototype.hasOwnProperty.call(t.en, "toString"), false, "inherited names are not texts");
    assert.equal(t.en.title, "Titel");
  } finally {
    Object.prototype.toString = toString;
  }
});

test("which languages need a catalog", () => {
  assert.equal(needsCatalog("de_DE"), true);
  assert.equal(needsCatalog("fr_FR"), false);
  assert.equal(needsCatalog("en-GB"), false);
});

const LOCALES_DIR = new URL("../../plugin/locales/", import.meta.url);

function flatten(obj: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v as Record<string, unknown>, key));
    } else {
      out[key] = v;
    }
  }
  return out;
}

function placeholders(s: string): string[] {
  return [...new Set(s.match(/\{\d+\}/g) ?? [])].sort();
}

test("plugin/locales/client-template.json matches registered client texts", () => {
  const disk = JSON.parse(readFileSync(new URL("client-template.json", LOCALES_DIR), "utf8")) as Record<string, unknown>;
  const live = template();
  // Filter out test-only namespaces registered by earlier tests in this file.
  const prodLive: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(live)) {
    if (!k.startsWith("test.")) prodLive[k] = v;
  }
  assert.deepEqual(
    disk,
    prodLive,
    "plugin/locales/client-template.json is out of date: run 'npm run i18n-template' in client/",
  );
});

test("every shipped client locale matches client-template.json keys, types and placeholders", () => {
  const tpl = flatten(JSON.parse(readFileSync(new URL("client-template.json", LOCALES_DIR), "utf8")) as Record<string, unknown>);
  const clientDir = new URL("client/", LOCALES_DIR);
  const files = readdirSync(clientDir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(files.length >= 4, `expected at least 4 client locales, found ${files.join(", ")}`);

  for (const file of files) {
    const loc = flatten(JSON.parse(readFileSync(new URL(file, clientDir), "utf8")) as Record<string, unknown>);
    const missing = Object.keys(tpl).filter((k) => !(k in loc));
    const extra = Object.keys(loc).filter((k) => !(k in tpl));
    assert.deepEqual(missing, [], `${file}: missing keys`);
    assert.deepEqual(extra, [], `${file}: unexpected extra keys`);

    for (const [k, expected] of Object.entries(tpl)) {
      const actual = loc[k];
      if (typeof expected === "string") {
        assert.equal(typeof actual, "string", `${file}: ${k} must be a string`);
        assert.ok((actual as string).trim().length > 0, `${file}: ${k} must not be empty`);
        assert.deepEqual(
          placeholders(actual as string),
          placeholders(expected),
          `${file}: ${k} placeholders mismatch`,
        );
      } else if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), `${file}: ${k} must be an array`);
        assert.equal((actual as unknown[]).length, expected.length, `${file}: ${k} array length mismatch`);
      }
    }
  }
});
