import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, setCsrfToken, setUnauthorizedHandler } from "./api";
import type { User } from "./types";

type AuthState = {
  user: User | null;
  loading: boolean;
  setupRequired: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  setup: (name: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);

  const accept = useCallback((data: { user: User; csrfToken: string }) => {
    setCsrfToken(data.csrfToken);
    setUser(data.user);
    setSetupRequired(false);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCsrfToken("");
      setUser(null);
    });
    (async () => {
      try {
        accept(await api<{ user: User; csrfToken: string }>("/api/auth/me"));
      } catch {
        try {
          const status = await api<{ setupRequired: boolean }>("/api/auth/status");
          setSetupRequired(status.setupRequired);
        } catch {
          // Backend unreachable: the sign-in screen shows the error on submit.
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [accept]);

  const value: AuthState = {
    user,
    loading,
    setupRequired,
    signIn: async (email, password) => accept(await api("/api/auth/login", { json: { email, password } })),
    setup: async (name, email, password) => accept(await api("/api/auth/setup", { json: { name, email, password } })),
    signOut: async () => {
      await api("/api/auth/logout", { method: "POST" }).catch(() => {});
      setCsrfToken("");
      setUser(null);
    }
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}
