export const KNOWLEDGE_LIMITS = {
  // Past this many characters of approved knowledge, the whole-knowledge-in-the-prompt approach
  // stops fitting comfortably and we should add embeddings (see CLAUDE.md, knowledge retrieval).
  approvedCharsBeforeEmbeddings: 400_000,

  // Imports cost money (one AI call each), so cap them per workspace.
  importsPerWorkspacePerDay: 20,

  pastedTextMaxChars: 200_000,
  pdfMaxBytes: 10 * 1024 * 1024,

  crawl: {
    maxPages: 25,
    maxBytesPerPage: 2 * 1024 * 1024,
    maxCharsPerPage: 60_000,
    requestTimeoutMs: 10_000,
    maxRedirects: 5,
  },

  // Text sent to the model in one call; larger crawls are split into several calls.
  maxCharsPerStructuringCall: 300_000,

  articleTitleMaxChars: 200,
  articleBodyMaxChars: 20_000,
} as const;
