-- Add writing complexity style, study methodology archetype, and dedicated academic abstract storage.
ALTER TABLE project_settings ADD COLUMN writing_complexity TEXT NOT NULL DEFAULT 'moderate';
ALTER TABLE project_settings ADD COLUMN study_archetype TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE project_memory ADD COLUMN abstract_text TEXT;
