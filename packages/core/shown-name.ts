/**
 * A name (a file, a server, a tool) as it goes into a question a person answers: on one line, with
 * nothing that does not show. A model can choose a file's name, and a line break in one could add a
 * sentence to the question.
 */
export const shownName = (name: string): string => name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
