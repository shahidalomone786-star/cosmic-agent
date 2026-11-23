-- Migration: Persist structured Project Design DNA on visual_project_design_briefs

ALTER TABLE "visual_project_design_briefs"
  ADD COLUMN IF NOT EXISTS "design_dna" jsonb;
