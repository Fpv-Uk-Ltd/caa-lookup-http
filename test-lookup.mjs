// Throwaway local test harness - not part of the deployed app.
// Exercises the Pages Function's onRequestGet exactly as Cloudflare would call it.
import { onRequestGet } from "./functions/api/lookup.js";

const [, , id, fname, lname] = process.argv;

const request = new Request(
  `https://example.test/api/lookup?id=${encodeURIComponent(id)}&fname=${encodeURIComponent(fname)}&lname=${encodeURIComponent(lname)}`
);

const response = await onRequestGet({ request });
console.log("status:", response.status);
console.log(JSON.stringify(await response.json(), null, 2));
