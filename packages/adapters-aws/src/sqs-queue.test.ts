import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { describe, expect, it } from "vitest";
import { parseJobMessage, SqsQueue } from "./sqs-queue.js";

describe("SqsQueue", () => {
  it("sends the job id as JSON to the queue url", async () => {
    const sent: unknown[] = [];
    const queue = new SqsQueue(
      { send: (command: unknown) => (sent.push(command), Promise.resolve({})) } as never,
      "https://sqs.example/q",
    );
    await queue.send({ jobId: "job-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(SendMessageCommand);
    expect((sent[0] as SendMessageCommand).input).toEqual({
      QueueUrl: "https://sqs.example/q",
      MessageBody: '{"jobId":"job-1"}',
    });
  });

  it("lets a send error through, so the pipeline can tell the agent", async () => {
    const queue = new SqsQueue({ send: () => Promise.reject(new Error("down")) } as never, "u");
    await expect(queue.send({ jobId: "j" })).rejects.toThrow("down");
  });
});

describe("parseJobMessage", () => {
  it("reads our own messages", () => {
    expect(parseJobMessage('{"jobId":"job-1"}')).toEqual({ jobId: "job-1" });
  });

  it.each(["not json", "[]", "null", '{"jobId":5}', '{"jobId":""}', "{}"])("rejects %s", (body) => {
    expect(() => parseJobMessage(body)).toThrow();
  });
});
