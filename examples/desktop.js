import { open } from "./client.js";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
const [file, action = "list", value, ...extra] = process.argv.slice(2);
if (
  !file ||
  extra.length ||
  !["list", "status", "send"].includes(action) ||
  (action !== "list" && !value)
)
  throw Error(
    'Use CONFIG [list | status REQUEST_ID | send "authorized prompt"]',
  );
const api = await open(path.resolve(file), true);
try {
  const info = await api.call("list");
  if (info.error || action === "list") {
    console.log(info);
    if (info.error) process.exitCode = 1;
  } else {
    let request_id = value;
    if (action === "send") {
      if (!info.allow_send) throw Error("Read-only grant");
      const issued = await api.call("issue");
      if (!issued.request_id) throw Error("No ID issued");
      request_id = issued.request_id;
      console.log({ request_id });
      const receipt = await api.call("continue", {
        thread_id: info.threads[0].thread_id,
        request_id,
        prompt: value,
      });
      console.log(receipt);
      if (receipt.error) throw Error("Not submitted");
    }
    for (let i = 0; i < 30; i++) {
      const r = await api.call("status", { request_id });
      if (
        !["unknown", "running"].includes(r.state) ||
        action === "status" ||
        i === 29
      ) {
        console.log(r);
        break;
      }
      await sleep(1500);
    }
  }
} finally {
  await api.close();
}
