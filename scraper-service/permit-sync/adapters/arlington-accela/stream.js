"use strict";

/**
 * Writes a portal response to disk while hashing it. The caller validates the first bytes
 * and records the file before the next download starts.
 */

const fs = require("node:fs");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { ShutdownError, SessionEndedError } = require("../../core/errors");

async function streamHttpToFile({ url, method = "GET", headers = {}, body = null, dest, signal }) {
  const res = await fetch(url, { method, headers, body, signal, redirect: "follow" });
  if (/Login\.aspx|SignIn\/SignIn|\/logout|\/signout/i.test(String(res.url || ""))) {
    throw new SessionEndedError("portal session ended");
  }
  const contentType = res.headers.get("content-type") || "";
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(dest);
  const chunks = [];
  let size = 0;
  const take = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (chunks.length < 8) chunks.push(buf);
    hash.update(buf);
    size += buf.length;
    return buf;
  };
  const finished = new Promise((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
  });
  try {
    const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
    if (!reader) {
      out.end(take(Buffer.from(await res.arrayBuffer())));
    } else {
      for (;;) {
        if (signal && signal.aborted) {
          await reader.cancel().catch(() => {});
          throw new ShutdownError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        const buf = take(value);
        if (!out.write(buf)) await once(out, "drain");
      }
      out.end();
    }
    await finished;
  } catch (err) {
    out.destroy();
    throw err;
  }
  return {
    path: dest,
    contentType,
    size,
    sha256: hash.digest("hex"),
    header: Buffer.concat(chunks).subarray(0, 512),
  };
}

module.exports = { streamHttpToFile };
