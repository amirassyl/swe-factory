import { checkApp, featureTests } from "./gates.js";
const app = process.cwd();
const results = await checkApp(
  app,
  featureTests(app),
  AbortSignal.timeout(180000),
);
for (const result of results)
  console.log(
    result.passed ? "PASS" : "FAIL",
    result.id,
    result.title,
    result.detail ?? "",
  );
if (results.some((r) => !r.passed)) process.exitCode = 1;
