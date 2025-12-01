// src/services/apiService.ts

import app, { auth } from "../firebase";
import { getStorage, ref as storageRef, getDownloadURL } from "firebase/storage";

// Initialize local instances tied to the firebase app
const storage = getStorage(app);

// Local Unsubscribe type (we're using backend polling, not Firestore onSnapshot)
type Unsubscribe = () => void;

// Access Vite env safely in TS by casting import.meta to any
console.log("API_BASE:", (import.meta as any).env?.VITE_API_BASE);
// API base — prefer `VITE_API_BASE` from environment, fall back to localhost:5001
const API_BASE = (import.meta as any).env?.VITE_API_BASE || "http://127.0.0.1:5001/api";

export interface HealthResponse {
  status: string;
  message: string;
  database: string;
}

export interface UserData {
  name: string;
  email: string;
  avatar?: string;
  role?: string;
}

export interface Activity {
  id?: string;
  userEmail: string;
  userName: string;
  action: string;
  description: string;
  timestamp: Date;
  groupId?: string;
  moduleId?: number;
}

export interface Group {
  id?: string;
  name: string;
  level: string;
  members: Array<{ id: string; name: string; email: string; avatar?: string }>;
  createdAt: Date;
}

class ApiService {

  // التحقق من حالة الباك اند (بدون auth)
  async checkHealth(): Promise<HealthResponse> {
    const response = await fetch(API_BASE + "/health");

    if (!response.ok) {
      throw new Error("HTTP error! status: " + response.status);
    }

    return await response.json();
  }

  // إرسال بيانات مستخدم (مع auth) - يستخدم الـ endpoint /users على السيرفر
  async addUser(userData: UserData): Promise<any> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error("User not authenticated");

    const response = await fetch(API_BASE + "/users", {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': "Bearer " + token,
      },
      body: JSON.stringify(userData)
    });

    if (!response.ok) {
      throw new Error("HTTP error! status: " + response.status);
    }

    return await response.json();
  }

  // Get user profile from Firestore (retrieves saved name)
  async getUserProfile(email: string): Promise<any> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error("User not authenticated");

    const response = await fetch(API_BASE + "/profile", {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': "Bearer " + token,
      },
      body: JSON.stringify({ email })
    });

    if (!response.ok) {
      throw new Error("HTTP error! status: " + response.status);
    }

    return await response.json();
  }

  // ✅ حذفت أو أوقفت دالة getUsers() لأنها تطلب endpoint /users الغير موجود في السيرفر
  // async getUsers(): Promise<any> { ... }

  // إرسال بيانات عامة (مع auth)
  async sendData(data: any): Promise<any> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error("User not authenticated");

    const response = await fetch(API_BASE + "/addData", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token,
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      throw new Error("HTTP error! status: " + response.status);
    }

    return await response.json();
  }

  // Record a login event (name, email, optional userAgent)
  async recordLogin(payload: { name: string; email: string; userAgent?: string }): Promise<any> {
    try {
      // try to use auth token if available but allow unauthenticated calls too
      const token = await auth.currentUser?.getIdToken();
      const headers: Record<string,string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;

      const response = await fetch(API_BASE + '/loginEvent', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) throw new Error('HTTP error! status: ' + response.status);
      return await response.json();
    } catch (err) {
      console.error('Failed to record login event', err);
      // Don't throw to avoid breaking login flow — caller can handle
      return null;
    }
  }

  // Fetch recent login events (for admin)
  async getLoginEvents(): Promise<any[]> {
    // Attach auth token so backend can verify admin identity
    const token = await auth.currentUser?.getIdToken();
    const headers: Record<string,string> = {};
    if (token) headers['Authorization'] = 'Bearer ' + token;

    const response = await fetch(API_BASE + '/loginEvents', { headers });
    if (!response.ok) throw new Error('HTTP error! status: ' + response.status);
    const json = await response.json();
    return json.events || [];
  }

  // Fetch list of users (admin-only)
  async getUsers(): Promise<any[]> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('User not authenticated');

    const response = await fetch(API_BASE + '/users', {
      headers: {
        'Authorization': 'Bearer ' + token,
      }
    });

    if (!response.ok) throw new Error('HTTP error! status: ' + response.status);
    const json = await response.json();
    return json.users || [];
  }

  // Save all app data to MongoDB
  async saveAppData(data: any): Promise<any> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('User not authenticated');

    const response = await fetch(API_BASE + '/appdata', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify(data)
    });

    if (!response.ok) throw new Error('HTTP error! status: ' + response.status);
    return await response.json();
  }

  // Get all app data from MongoDB
  async loadAppData(): Promise<any> {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('User not authenticated');

    const response = await fetch(API_BASE + '/appdata', {
      headers: {
        'Authorization': 'Bearer ' + token,
      }
    });

    if (!response.ok) throw new Error('HTTP error! status: ' + response.status);
    return await response.json();
  }

  // ============ Firestore Real-Time Functions ============

  /**
   * Watch all registered students in real-time (admin-only)
   * Filters by students collection with active status
   */
  watchStudents(callback: (students: any[]) => void): Unsubscribe {
    // Poll backend /api/users to get cloud-stored students (works across devices)
    let stopped = false;
    const fetchAndEmit = async () => {
      try {
        const students = await this.getUsers();
        // Resolve avatars via storage where necessary
        const resolved = await Promise.all((students || []).map(async (s: any) => {
          const student = { ...s };
          if (student.avatar && typeof student.avatar === 'string' && !student.avatar.startsWith('http')) {
            try {
              student.avatar = await this.getStorageUrl(student.avatar);
            } catch (e) {
              // leave as-is
            }
          }
          return student;
        }));
        if (!stopped) callback(resolved);
      } catch (err) {
        console.error('Error polling students from backend:', err);
        if (!stopped) callback([]);
      }
    };

    // Initial fetch
    fetchAndEmit();
    const id = setInterval(fetchAndEmit, 10000); // poll every 10s

    // Return unsubscribe compatible function
    const unsubscribe: Unsubscribe = () => {
      stopped = true;
      clearInterval(id);
    };
    return unsubscribe;
  }

  /**
   * Watch all activities in real-time (admin-only)
   * Orders by timestamp descending
   */
  watchActivities(callback: (activities: Activity[]) => void): Unsubscribe {
    // Poll backend /api/activities if available
    let stopped = false;
    const fetchAndEmit = async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        const headers: Record<string,string> = {};
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const resp = await fetch(API_BASE + '/activities', { headers });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const json = await resp.json();
        if (!stopped) callback(json.activities || []);
      } catch (err) {
        // If endpoint missing or error, emit empty list
        if (!stopped) callback([]);
      }
    };
    fetchAndEmit();
    const id = setInterval(fetchAndEmit, 10000);
    const unsubscribe: Unsubscribe = () => { stopped = true; clearInterval(id); };
    return unsubscribe;
  }

  /**
   * Watch all groups in real-time (admin-only)
   * Orders by createdAt descending
   */
  watchGroups(callback: (groups: Group[]) => void): Unsubscribe {
    // Poll backend /api/groups if available
    let stopped = false;
    const fetchAndEmit = async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        const headers: Record<string,string> = {};
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const resp = await fetch(API_BASE + '/groups', { headers });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const json = await resp.json();
        if (!stopped) callback(json.groups || []);
      } catch (err) {
        if (!stopped) callback([]);
      }
    };
    fetchAndEmit();
    const id = setInterval(fetchAndEmit, 15000);
    const unsubscribe: Unsubscribe = () => { stopped = true; clearInterval(id); };
    return unsubscribe;
  }

  /**
   * Record an activity to Firestore (called by frontend when significant events occur)
   */
  async recordActivity(activity: Omit<Activity, 'id' | 'timestamp'>): Promise<void> {
    try {
      const token = await auth.currentUser?.getIdToken();
      const headers: Record<string,string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;

      // Send activity to backend which persists to MongoDB (Plan B)
      const resp = await fetch(API_BASE + '/activities', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...activity, timestamp: new Date().toISOString() })
      });
      if (!resp.ok) {
        // backend may not expose /activities; log and continue
        console.warn('recordActivity: backend responded with', resp.status);
      }
    } catch (error) {
      console.error('Failed to record activity to backend:', error);
    }
  }

  // Get the currently signed-in Firebase user (or null)
  getCurrentUser() {
    return auth.currentUser || null;
  }

  // Resolve a Cloud Storage path or return the given URL if already an http(s) URL
  async getStorageUrl(pathOrUrl: string): Promise<string> {
    if (!pathOrUrl) return '';
    if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) return pathOrUrl;

    try {
      const ref = storageRef(storage, pathOrUrl);
      const url = await getDownloadURL(ref);
      return url;
    } catch (err) {
      // Try fallback: if path looks like a gs:// URL
      if (pathOrUrl.startsWith('gs://')) {
        try {
          const trimmed = pathOrUrl.replace('gs://', '');
          const ref2 = storageRef(storage, trimmed);
          return await getDownloadURL(ref2);
        } catch (e) {
          throw e;
        }
      }
      throw err;
    }
  }

  /**
   * Watch students by email (for single student view)
   */
  watchStudentByEmail(email: string, callback: (student: any | null) => void): Unsubscribe {
    // Poll backend profile endpoint
    let stopped = false;
    const fetchAndEmit = async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) { if (!stopped) callback(null); return; }
        const resp = await fetch(API_BASE + '/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ email })
        });
        if (!resp.ok) { if (!stopped) callback(null); return; }
        const json = await resp.json();
        if (!stopped) callback(json.student || null);
      } catch (err) {
        if (!stopped) callback(null);
      }
    };
    fetchAndEmit();
    const id = setInterval(fetchAndEmit, 10000);
    const unsubscribe: Unsubscribe = () => { stopped = true; clearInterval(id); };
    return unsubscribe;
  }
}

export const apiService = new ApiService();