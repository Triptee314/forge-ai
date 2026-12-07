import { tracker, call } from "./grpc.js";

const token = process.env.TOKEN;
if (!token) throw new Error("Set TOKEN first");

const result = await call(tracker, "ListProjects", {}, {
  authorization: `Bearer ${token}`,
});
console.log(JSON.stringify(result, null, 2));