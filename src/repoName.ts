/** `folder` as a repository's name on GitHub, which has only a-z, digits, dots, dashes and underscores. */
export const repoName = (folder: string) =>
  folder.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 100) || "paper";
