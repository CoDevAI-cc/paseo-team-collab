import { afterEach, describe, expect, it } from "vitest";
import { getTeamCollabHostEntry, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import {
  BotDefinitionSchema,
  BotRuntimeSummarySchema,
  BotThreadSummarySchema,
  teamCollabBotsBrainReadRpc,
} from "../shared/contracts.js";
import {
  makeBotBrainOutput,
  makeBotDefinition,
  makeBotHostRegistration,
  makeBotRuntimeSummary,
  makeBotThreadSummary,
} from "./helpers/bot-fixtures.js";

describe("typed bot test fixture builders", () => {
  afterEach(() => {
    resetTeamCollabHostRegistry();
  });

  it("produce schema-valid BotDefinition, BotThreadSummary, BotRuntimeSummary, and Brain outputs", () => {
    const bot = makeBotDefinition({ id: "fixture-custom-1", scope: "team", teamSlug: "core" });
    expect(BotDefinitionSchema.parse(bot).id).toBe("fixture-custom-1");

    const thread = makeBotThreadSummary({ botId: bot.id, liveModeId: "auto" });
    expect(BotThreadSummarySchema.parse(thread).liveModeId).toBe("auto");

    const summary = makeBotRuntimeSummary({ bot, threads: [thread], hostId: "linux-runner-eu" });
    const parsedSummary = BotRuntimeSummarySchema.parse(summary);
    expect(parsedSummary.threads[0]?.botId).toBe("fixture-custom-1");
    expect(parsedSummary.hostId).toBe("linux-runner-eu");

    const brain = makeBotBrainOutput({ bot, threads: [thread] });
    expect(teamCollabBotsBrainReadRpc.output.parse(brain).bot.id).toBe("fixture-custom-1");
  });

  it("registers a functional typed host stub without casting", async () => {
    const reg = makeBotHostRegistration({ hostId: "mac-studio-01" });
    const entry = getTeamCollabHostEntry("mac-studio-01");
    expect(entry).toBeDefined();

    const fetched = await entry!.getBot?.({ botId: "ops-fixture-1", actorMemberId: "alex" });
    expect(fetched?.found).toBe(true);
    expect(fetched?.summary?.bot.id).toBe("ops-fixture-1");

    reg.dispose();
    expect(getTeamCollabHostEntry("mac-studio-01")).toBeNull();
  });
});
