import { DatabaseSync } from 'node:sqlite'

/** The panel controller creates this table after the source plugin may already be running. */
export function openProjectRegistry(path: string) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE projectRouting(repository TEXT PRIMARY KEY,sharedChatId TEXT,description TEXT,signals TEXT,
    allowedUsers TEXT,dedicatedChatId TEXT,sharedSince TEXT,userSince TEXT,dedicatedSince TEXT,revision TEXT)`)
  return db
}
