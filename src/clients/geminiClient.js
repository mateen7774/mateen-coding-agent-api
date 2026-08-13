import { GoogleGenAI } from "@google/genai";

import { aiConfig } from "../config/aiConfig.js";

export const geminiClient =
  new GoogleGenAI({
    apiKey: aiConfig.gemini.apiKey,
  });