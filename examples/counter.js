import { open, wait } from "./client.js";
const api = await open(process.argv[2]);
try {
  console.log(await api.names());
  let thread_id;
  for (const prompt of [
    "Describe a simple counter page. Do not use tools.",
    "Add a reset button to the previous description. Do not use tools.",
  ]) {
    const { request_id, error } = await api.call("issue");
    if (error) throw Error(error);
    console.log({ request_id });
    const r = await api.call(thread_id ? "continue" : "create", {
      request_id,
      prompt,
      ...(thread_id ? { thread_id } : {}),
    });
    if (r.state !== "accepted") {
      console.log(r);
      process.exitCode = 1;
      break;
    }
    thread_id = r.thread_id;
    const result = await wait(api, request_id);
    console.log(result);
    if (result.state !== "completed") {
      process.exitCode = 1;
      break;
    }
  }
} finally {
  await api.close();
}
