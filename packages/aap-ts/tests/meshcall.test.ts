import assert from "node:assert/strict";
import test from "node:test";

import { ErrorCode, MethodNotFoundError, type MeshCallRpc } from "meshcall";

import { AapError } from "../src/errors.js";
import { connectMeshCall } from "../src/meshcall.js";

test("connectMeshCall maps MeshCall METHOD_NOT_FOUND to AapError(unsupported_capability) for unary and stream calls", async () => {
  const rpc: MeshCallRpc = {
    async unary(service: string, method: string) {
      throw new MethodNotFoundError(`Unknown method ${service}.${method}`);
    },
    serverStream(service: string, method: string) {
      return {
        async *[Symbol.asyncIterator]() {
          throw new MethodNotFoundError(`Unknown method ${service}.${method}`);
        },
        async cancel() {},
      } as unknown as ReturnType<MeshCallRpc["serverStream"]>;
    },
  } as unknown as MeshCallRpc;

  const client = connectMeshCall(rpc, { instance: "legacy-dsh" });

  await assert.rejects(
    () => client.getCommands("s1"),
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "unsupported_capability");
      assert.equal(err.details?.mesh_code, ErrorCode.METHOD_NOT_FOUND);
      assert.match(err.message, /Unknown method aap\.v1\.Sessions\.get_commands/);
      return true;
    },
  );

  await assert.rejects(
    () => client.getSlots({ session_id: "s1" }),
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "unsupported_capability");
      assert.equal(err.details?.mesh_code, ErrorCode.METHOD_NOT_FOUND);
      assert.match(err.message, /Unknown method aap\.v1\.Sessions\.get_slots/);
      return true;
    },
  );

  await assert.rejects(
    async () => {
      for await (const _ev of client.watchSlots({ session_id: "s1" })) {
        // should fail before yielding
      }
    },
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "unsupported_capability");
      assert.equal(err.details?.mesh_code, ErrorCode.METHOD_NOT_FOUND);
      assert.match(err.message, /Unknown method aap\.v1\.Sessions\.watch_slots/);
      return true;
    },
  );
});
