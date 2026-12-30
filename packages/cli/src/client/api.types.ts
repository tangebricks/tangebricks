// The types of the app's API, written from openapi.json by `npm run client`. The next run writes it again, so change openapi.json and not this file.

export interface Notes {
  id: string;
  title: string;
  done: boolean | null;
  status: "open" | "closed" | null;
  /** Format: date */
  due: string | null;
  /** An amount in minor units (1999 for 19.99) and its currency */
  price: {
    amount: number;
    currency: "INR" | "USD";
  } | null;
  /** UTC, as SQLite writes it: YYYY-MM-DD HH:MM:SS */
  created_at: string;
  /** UTC, as SQLite writes it: YYYY-MM-DD HH:MM:SS */
  updated_at: string;
}

export interface NotesCreate {
  title: string;
  done?: boolean | null;
  status?: "open" | "closed" | null;
  /** Format: date */
  due?: string | null;
  /** An amount in minor units (1999 for 19.99) and its currency */
  price?: {
    amount: number;
    currency: "INR" | "USD";
  } | null;
}

export interface NotesUpdate {
  title?: string;
  done?: boolean | null;
  status?: "open" | "closed" | null;
  /** Format: date */
  due?: string | null;
  /** An amount in minor units (1999 for 19.99) and its currency */
  price?: {
    amount: number;
    currency: "INR" | "USD";
  } | null;
}

/** Every route: what it takes, and what it answers when it succeeds. */
export interface ApiRoutes {
  "/api/notes": {
    /** List notes */
    get: {
      query?: {
        /** How many records to answer (50 when left out) */
        limit?: number;
        /** How many records to skip, newest first */
        offset?: number;
      };
      answer: {
        items: Notes[];
        /** How many records the workspace has */
        total: number;
        limit: number;
        offset: number;
      };
    };
    /** Create notes */
    post: {
      body: NotesCreate;
      answer: {
        item: Notes;
      };
    };
  };
  "/api/notes/{id}": {
    /** Get notes by ID */
    get: {
      path: {
        /** notes record ID */
        id: string;
      };
      answer: {
        item: Notes;
      };
    };
    /** Update notes */
    patch: {
      path: {
        /** notes record ID */
        id: string;
      };
      body: NotesUpdate;
      answer: {
        item: Notes;
      };
    };
    /** Delete notes */
    delete: {
      path: {
        /** notes record ID */
        id: string;
      };
      answer: {
        deleted: true;
      };
    };
  };
}
