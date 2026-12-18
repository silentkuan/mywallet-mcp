import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { config } from './config.js';
import { createPgStore, type DocStore } from './pgStore.js';

// Firebase Admin is always initialised: the web data API verifies Firebase login tokens with it.
// Admin SDK bypasses App Check and Firestore security rules entirely —
// access control is enforced here by pinning to TARGET_USER_ID from env.
if (getApps().length === 0) {
  initializeApp({
    credential: cert({
      projectId: config.FIREBASE_PROJECT_ID,
      clientEmail: config.FIREBASE_CLIENT_EMAIL,
      privateKey: config.FIREBASE_PRIVATE_KEY,
    }),
  });
}

// User data store: local Postgres, or the old Firestore DB (same API, so switching back is one env change).
function createStore(): DocStore {
  const firestore = () => {
    const fs = getFirestore();
    fs.settings({ ignoreUndefinedProperties: true });
    return fs as unknown as DocStore;
  };
  if (config.DB_BACKEND === 'postgres') return createPgStore(config.DATABASE_URL!);
  // Transition: writes only to Postgres, old Firestore data still visible until it has been imported
  if (config.DB_BACKEND === 'hybrid') return createPgStore(config.DATABASE_URL!, { fallback: firestore(), newRecordsSince: config.DB_NEW_RECORDS_SINCE });
  return firestore();
}

const db = createStore();
console.log(`[db] backend: ${config.DB_BACKEND}`);
export { db };
