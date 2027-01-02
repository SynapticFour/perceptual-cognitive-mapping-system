import { isUuidString } from "@/lib/atlas-self-nomination-persist";
import { generateSessionId } from "./supabase";
import { assessmentDimensionWeightsToDbJson } from "./supabase-mappers";
import { QuestionResponse } from "@/data/questions";
import { validateAssessmentVersion, AssessmentTracker } from "./assessment-versioning";
import type { StoredPipelineSession } from "@/types/pipeline-session";
import type { Json } from "@/types/database.types";
import { readAssessmentContextFromStorage } from "@/types/assessment-context";
import {
  type OfflineResponseRow,
  appendOfflineResponseRow,
  attachOfflineCompletion,
  questionResponsesToOfflineRows,
} from "@/lib/offline-storage";
import { getQuestionBankSync } from "@/data/question-bank-state";
import { extractCloudErrorDetails, recordCloudSyncAttempt } from "@/lib/cloud-sync-telemetry";
import { restoreSecretForSession } from "@/lib/restore-secret";
import { postSessionSave } from "@/lib/session-save-client";
import { isCloudResearchStorageEnabled } from "@/lib/research-cloud-consent";

function logSupabaseFailure(context: string, err: unknown): void {
  if (process.env.NODE_ENV !== "development") return;
  console.warn(`[PCMS data-collection] ${context}`, err);
}

// RESEARCH-GRADE: Enhanced data structure for research integrity
export interface ResearchAssessmentData {
  session_id: string;
  assessment_version: string;
  timestamp: string;
  duration_ms: number;
  question_path: string[];
  responses: {
    question_id: string;
    response: number;
    response_time_ms: number;
    timestamp: string;
  }[];
  /** Pipeline v2 payload (StoredPipelineSession) or legacy JSON — stored as Json in Postgres. */
  final_profile: Json;
  completion_status: "confidence_met" | "max_questions" | "user_exit";
  cultural_context: "western" | "ghana" | "universal";
}

export class DataCollectionService {
  private sessionId: string | null = null;
  private startTime: Date | null = null;
  private questionPath: string[] = [];
  private assessmentVersion: string = "v1.0"; // RESEARCH-GRADE: Version tracking
  private responses: {
    question_id: string;
    response: number;
    response_time_ms: number;
    timestamp: string;
  }[] = [];
  private assessmentTracker: AssessmentTracker; // RESEARCH-GRADE: Version tracking

  constructor() {
    this.assessmentTracker = new AssessmentTracker(this.assessmentVersion);
    this.initializeSession();
  }

  private initializeSession() {
    // Check for existing session
    const existingSessionId = localStorage.getItem("pcms-session-id");
    // A paper import leaves an id that is no UUID; the database takes only UUIDs.
    if (existingSessionId && isUuidString(existingSessionId)) {
      this.sessionId = existingSessionId;
    } else {
      this.sessionId = generateSessionId();
      localStorage.setItem("pcms-session-id", this.sessionId);
    }

    // The server creates the session with the first saved answer.
    this.startTime = new Date();
  }

  async recordQuestionResponse(
    response: QuestionResponse,
    questionCategory: string,
    dimensionWeights: Record<string, number>,
  ) {
    if (!this.sessionId) return;

    // RESEARCH-GRADE: Track question path and structured responses
    this.questionPath.push(response.questionId);
    this.responses.push({
      question_id: response.questionId,
      response: response.response,
      response_time_ms: response.responseTimeMs,
      timestamp: response.timestamp.toISOString(),
    });

    // RESEARCH-GRADE: Add tracking checkpoint
    this.assessmentTracker.addCheckpoint("question_answered", {
      questionId: response.questionId,
      responseTime: response.responseTimeMs,
    });

    // Same gate as saveFinalPipeline: no cloud write unless
    // the environment is configured and the participant set the opt-in flag. Default is off.
    if (!isCloudResearchStorageEnabled()) {
      return;
    }

    const offlineNow = typeof navigator !== "undefined" && navigator.onLine === false;
    const culturalContext = readAssessmentContextFromStorage()?.culturalContext ?? "universal";
    const row: OfflineResponseRow = {
      questionId: response.questionId,
      response: response.response,
      responseTimeMs: response.responseTimeMs,
      timestamp: response.timestamp.toISOString(),
      questionCategory,
      dimensionWeights: assessmentDimensionWeightsToDbJson(dimensionWeights),
    };

    if (offlineNow) {
      await appendOfflineResponseRow(this.sessionId, row, { culturalContext });
      recordCloudSyncAttempt("question_response_offline", false);
      return;
    }

    const sessionId = this.sessionId;
    try {
      await postSessionSave({
        session: {
          id: sessionId,
          consentTimestamp: localStorage.getItem("pcms-consent-timestamp") ?? "",
          culturalContext,
        },
        responses: [row],
      });
      recordCloudSyncAttempt("question_response", true);
    } catch (err) {
      logSupabaseFailure("recordQuestionResponse", err);
      recordCloudSyncAttempt("question_response", false, extractCloudErrorDetails(err));
      try {
        await appendOfflineResponseRow(sessionId, row, { culturalContext });
      } catch (queueErr) {
        logSupabaseFailure("recordQuestionResponse/offline_queue", queueErr);
      }
    }
  }

  async saveFinalPipeline(
    stored: StoredPipelineSession,
    questionHistory: QuestionResponse[],
    completionStatus:
      "confidence_met" | "max_questions" | "user_exit" | "diminishing_returns" = "user_exit",
  ) {
    if (!this.sessionId || !this.startTime) return;

    /** `diminishing_returns` is stored as `confidence_met` for Postgres CHECK constraints; localStorage keeps the semantic reason. */
    const completionForRemote: "confidence_met" | "max_questions" | "user_exit" =
      completionStatus === "diminishing_returns" ? "confidence_met" : completionStatus;

    this.assessmentTracker.addCheckpoint("assessment_completed", {
      completionStatus,
      totalQuestions: this.questionPath.length,
      pipelineVersion: stored.version,
      responseCount: stored.responseCount,
    });

    const durationMs = new Date().getTime() - this.startTime.getTime();

    const culturalContext = readAssessmentContextFromStorage()?.culturalContext ?? "universal";
    const researchData: ResearchAssessmentData = {
      session_id: this.sessionId,
      assessment_version: this.assessmentVersion,
      timestamp: new Date().toISOString(),
      duration_ms: durationMs,
      question_path: [...this.questionPath],
      responses: [...this.responses],
      final_profile: stored as unknown as Json,
      completion_status: completionForRemote,
      cultural_context: culturalContext,
    };

    // RESEARCH-GRADE: Validate data structure before saving
    const validation = validateAssessmentVersion(researchData);
    if (!validation.isValid) {
      console.error("Assessment data validation failed:", validation.errors);
      // Still save but with warnings
    }

    const consentTs = localStorage.getItem("pcms-consent-timestamp") || "";
    const online = typeof navigator === "undefined" || navigator.onLine;

    let remoteOk = false;

    if (isCloudResearchStorageEnabled()) {
      const completionTimeSeconds = Math.round(durationMs / 1000);
      // All answers again: one that failed to save on its own is in here too.
      let bank: ReturnType<typeof getQuestionBankSync> = [];
      try {
        bank = getQuestionBankSync();
      } catch (err) {
        logSupabaseFailure("saveFinalPipeline/question_bank", err);
      }
      const byId = new Map(bank.map((q) => [q.id, q]));
      const responseRows = questionResponsesToOfflineRows(questionHistory, (id) => {
        const q = byId.get(id);
        return q
          ? {
              category: q.category || "general",
              dimensionWeights: q.dimensionWeights as Record<string, number>,
            }
          : null;
      });

      if (online) {
        try {
          await postSessionSave({
            session: { id: this.sessionId, consentTimestamp: consentTs, culturalContext },
            responses: responseRows,
            completion: {
              profile: stored,
              completionTimeSeconds,
              research: {
                assessment_version: researchData.assessment_version,
                timestamp: researchData.timestamp,
                duration_ms: researchData.duration_ms,
                question_path: researchData.question_path,
                responses: researchData.responses,
                completion_status: researchData.completion_status,
              },
            },
          });
          remoteOk = true;
        } catch (err) {
          logSupabaseFailure("saveFinalPipeline", err);
        }
      }

      if (!remoteOk) {
        try {
          await attachOfflineCompletion(this.sessionId, {
            profile: stored,
            research: researchData,
            completionTimeSeconds,
            completionStatus,
            consentTimestamp: consentTs,
            responseRows,
            restoreSecret: restoreSecretForSession(this.sessionId),
          });
        } catch (e) {
          if (process.env.NODE_ENV === "development") {
            console.warn("[PCMS data-collection] Failed to queue offline completion", e);
          }
        }
      }
    } else {
      if (process.env.NODE_ENV === "development") {
        console.warn(
          "[PCMS data-collection] Cloud storage not enabled by consent/environment, skipping database operations",
        );
      }
      // Store research data locally as fallback
      localStorage.setItem(`pcms-research-${this.sessionId}`, JSON.stringify(researchData));
    }

    if (isCloudResearchStorageEnabled()) {
      recordCloudSyncAttempt("assessment_complete", remoteOk);
    }

    localStorage.removeItem("pcms-question-history");
    localStorage.removeItem("pcms-session-id");

    this.questionPath = [];
    this.responses = [];
    this.sessionId = null;
    this.startTime = null;
    this.assessmentTracker = new AssessmentTracker(this.assessmentVersion);
    this.initializeSession();
  }

  /**
   * Cross-person counts are not available. Saved answers are not used for research.
   */
  async getResearchStats() {
    return {
      totalProfiles: 0,
      averageCompletionTime: 0,
      totalResponses: 0,
    };
  }

  // RESEARCH-GRADE: Get current assessment data for research purposes
  getCurrentAssessmentData(): Partial<ResearchAssessmentData> | null {
    if (!this.sessionId || !this.startTime) return null;

    const currentDuration = new Date().getTime() - this.startTime.getTime();

    const culturalContext = readAssessmentContextFromStorage()?.culturalContext ?? "universal";
    return {
      session_id: this.sessionId,
      assessment_version: this.assessmentVersion,
      timestamp: new Date().toISOString(),
      duration_ms: currentDuration,
      question_path: [...this.questionPath],
      responses: [...this.responses],
      cultural_context: culturalContext,
    };
  }

  // RESEARCH-GRADE: Get assessment version
  getAssessmentVersion(): string {
    return this.assessmentVersion;
  }

  // RESEARCH-GRADE: Set assessment version (for future upgrades)
  setAssessmentVersion(version: string): void {
    this.assessmentVersion = version;
    this.assessmentTracker = new AssessmentTracker(version);
  }

  // RESEARCH-GRADE: Get assessment tracking data
  getAssessmentTrackingData(): ReturnType<AssessmentTracker["generateTrackingData"]> {
    return this.assessmentTracker.generateTrackingData();
  }

  // RESEARCH-GRADE: Validate current assessment data
  validateCurrentAssessmentData(): ReturnType<typeof validateAssessmentVersion> {
    const currentData = this.getCurrentAssessmentData();
    if (!currentData) {
      return {
        isValid: false,
        version: "unknown",
        errors: ["No assessment data available"],
        warnings: [],
      };
    }
    return validateAssessmentVersion(currentData);
  }
}

// Singleton instance
export const dataCollectionService = new DataCollectionService();
