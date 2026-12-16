// What a play made that a reply can claim but the chat text does not show: reminders and the
// contents of files posted in a chat. The judge checks "I set the reminders" and "the CSV has a
// reason for each person" against these (12-16 client hand-off plays scored both unverifiable).

const TEXT_FILE = /^text\/|^application\/(json|csv)/;
const MAX_FILE_CHARS = 6000;

/** Open reminders created since the play started, as the page lists them. */
export async function remindersMadeSince(rpc, since) {
  const list = await rpc("recruiting/reminders/list", { status: "open" }).catch(() => null);
  return (list?.items ?? [])
    .filter((item) => Date.parse(item.createdAt) >= since)
    .map(({ title, dueAt, roleId, candidateKey, party }) => ({
      title,
      dueAt,
      roleId,
      candidateKey,
      party,
    }));
}

/** The text files these chat messages posted since the play started, with their contents. */
export async function filesPostedSince(rpc, messages, since) {
  const blocks = messages
    .filter((message) => Date.parse(message.createdAt) >= since)
    .flatMap((message) => (message.blocks ?? []).filter((block) => block.kind === "file"));
  const files = [];
  for (const block of blocks.filter((item) => TEXT_FILE.test(item.mimeType ?? ""))) {
    const artifact = await rpc("artifacts/getById", { artifactId: block.artifactId }).catch(
      () => null,
    );
    const text = artifact?.contentBase64
      ? Buffer.from(artifact.contentBase64, "base64").toString("utf8")
      : null;
    files.push({
      name: block.name,
      content: text === null ? "unreadable" : text.slice(0, MAX_FILE_CHARS),
    });
  }
  return files;
}
