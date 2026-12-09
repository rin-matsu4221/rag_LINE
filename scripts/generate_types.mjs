import { compileFromFile } from "json-schema-to-typescript";
import { writeFile } from "node:fs/promises";
for (const name of ["rag-request", "rag-event"]) {
  await writeFile(`packages/contracts/src/generated/${name}.d.ts`, await compileFromFile(`packages/contracts/schemas/${name}.schema.json`, { bannerComment: "/* Generated from Pydantic schema. */" }));
}
