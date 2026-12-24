-- NULL identifies older installations with no asset manifest.
ALTER TABLE template_installation ADD COLUMN asset_manifest TEXT;
