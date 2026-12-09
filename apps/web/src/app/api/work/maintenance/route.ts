import { queueConsumer } from "../../../../../../../src/queue-consumer";
export const runtime = "nodejs";
export const maxDuration = 300;
export const POST = queueConsumer("maintenance");
