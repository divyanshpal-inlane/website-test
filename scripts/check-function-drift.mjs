#!/usr/bin/env node
// Lists deployed edge functions that are OLDER than the newest commit in their own code or shared imports.
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_ACCESS_TOKEN=... [GIT_REF=origin/main] node scripts/check-function-drift.mjs
// A flagged function is not always wrong (the shared file may not affect it), but it must be looked at before a release.
import { execFileSync } from "node:child_process";
import path from "node:path";

const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
const token = process.env.SUPABASE_ACCESS_TOKEN || "";
const ref = process.env.GIT_REF || "HEAD";
if (!url || !token) { console.error("Set SUPABASE_URL and SUPABASE_ACCESS_TOKEN."); process.exit(2); }
const project = new URL(url).hostname.split(".")[0];
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1e8, stdio: ["ignore", "pipe", "ignore"] });
const show = (p) => { try { return git("show", `${ref}:${p}`); } catch { return null; } };
const deployed = await (await fetch(`https://api.supabase.com/v1/projects/${project}/functions`, { headers: { authorization: `Bearer ${token}` } })).json();

function closure(entry) {
  const seen = new Set(), stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    const text = show(file);
    if (text == null) continue;
    seen.add(file);
    for (const m of text.matchAll(/(?:from\s+|import\()"(\.[^"]+)"/g)) stack.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])));
  }
  return [...seen];
}
let flagged = 0;
for (const fn of deployed) {
  const entry = `supabase/functions/${fn.slug}/index.ts`;
  if (show(entry) == null) continue; // not owned by this repo
  let newest = 0, newestFile = "";
  for (const f of closure(entry)) {
    const t = Number(git("log", "-1", "--format=%ct", ref, "--", f).trim()) || 0;
    if (t > newest) { newest = t; newestFile = f; }
  }
  if (newest * 1000 > new Date(fn.updated_at).getTime()) {
    flagged++;
    console.log(`OLDER ${fn.slug.padEnd(30)} deployed ${new Date(fn.updated_at).toISOString().slice(0, 16)}  code ${new Date(newest * 1000).toISOString().slice(0, 16)}  ${newestFile.replace("supabase/functions/", "")}`);
  }
}
console.log(flagged ? `${flagged} function(s) older than their code` : "No drift");
