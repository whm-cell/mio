import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { VoiceError } from '../../audio/voices/contracts.ts';
import type { CatalogVoice, VoiceFilters } from '../../audio/voices/contracts.ts';
import type { CustomProviderView } from './contracts.ts';

export interface CustomVoiceRow extends Omit<CatalogVoice, 'upstreamId'> {
  id: string;
  provider_id: string;
  upstream_id: string;
  favorite: boolean;
  present: boolean;
  manual: boolean;
  created_at: string;
  cursor_time: string;
}

const columns = `v.id,v.provider_id,v.source,v.upstream_id,
  v.name,v.descriptions,v.favorite,v.present,v.manual,
  to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;

type VoiceQuery = <Row extends object>(
  sql: string,
  values?: unknown[],
) => Promise<{
  rows: Row[];
  rowCount: number | null;
}>;
type RefreshTarget = Pick<CustomProviderView, 'baseUrl' | 'authMode' | 'credentialVersion'>;
type VoiceMutation = <T>(
  owner: string,
  providerId: string,
  expected: RefreshTarget | null,
  action: (query: VoiceQuery) => Promise<T>,
) => Promise<T>;

export function createCustomVoiceStore(query: VoiceQuery, mutate: VoiceMutation) {
  return {
    async list(owner: string, filters: VoiceFilters, providerIds: readonly string[]) {
      if (!providerIds.length) return { items: [], total: 0, catalogTotal: 0 };
      const { search, source, favorite, before, limit } = filters;
      // Custom voices have no indexed platform metadata; they cannot match an exact facet.
      const hasDimension = Boolean(
        filters.language || filters.accent || filters.gender || filters.age,
      );
      const escaped = search.replace(/[\\%_]/g, '\\$&');
      const { rows } = await query<{
        items: CustomVoiceRow[];
        total: number;
        catalogTotal: number;
      }>(
        `WITH catalog AS MATERIALIZED (
          SELECT ${columns} FROM mio_custom_provider_voices v
          WHERE v.owner_id=$1 AND v.provider_id=ANY($2::uuid[]) AND v.present
        ), matching AS (
          SELECT * FROM catalog v WHERE ${hasDimension ? 'false AND' : ''} ($3::text='' OR v.name ILIKE '%'||$3||'%' OR v.upstream_id ILIKE '%'||$3||'%'
              OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(v.descriptions) d WHERE d ILIKE '%'||$3||'%'))
            AND ($4::text IS NULL OR v.source=$4) AND ($5::boolean IS NULL OR v.favorite=$5)
        ) SELECT (SELECT count(*)::integer FROM catalog) AS "catalogTotal",
          (SELECT count(*)::integer FROM matching) AS total,
          COALESCE((SELECT jsonb_agg(item ORDER BY item.created_at DESC,item.id DESC)
            FROM (SELECT * FROM matching
              WHERE $6::timestamptz IS NULL OR (created_at::timestamptz,id)<($6::timestamptz,$7::uuid)
              ORDER BY created_at DESC,id DESC LIMIT $8) item),'[]'::jsonb) AS items`,
        [
          owner,
          providerIds,
          escaped,
          source,
          favorite,
          before?.time ?? null,
          before?.id ?? null,
          limit + 1,
        ],
      );
      return rows[0]!;
    },
    async owned(owner: string, id: string, providerId?: string): Promise<CustomVoiceRow> {
      const { rows } = await query<CustomVoiceRow>(
        `SELECT ${columns} FROM mio_custom_provider_voices v
          WHERE v.owner_id=$1 AND v.id=$2 AND ($3::uuid IS NULL OR v.provider_id=$3)`,
        [owner, id, providerId ?? null],
      );
      if (!rows[0]) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
      return rows[0];
    },
    async favorite(owner: string, id: string, favorite: boolean) {
      const { rowCount } = await query(
        `UPDATE mio_custom_provider_voices SET favorite=$3,updated_at=clock_timestamp()
          WHERE owner_id=$1 AND id=$2`,
        [owner, id, favorite],
      );
      if (!rowCount) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
    },
    async sync(owner: string, target: RefreshTarget & { id: string }, voices: CatalogVoice[]) {
      const providerId = target.id;
      return mutate(owner, providerId, target, async (write) => {
        await write(
          `UPDATE mio_custom_provider_voices SET present=false,updated_at=clock_timestamp()
            WHERE owner_id=$1 AND provider_id=$2 AND NOT manual`,
          [owner, providerId],
        );
        await write(
          `INSERT INTO mio_custom_provider_voices AS v
            (id,provider_id,owner_id,source,upstream_id,name,descriptions)
          SELECT entry.id,$1,$2,entry.source,entry."upstreamId",entry.name,entry.descriptions
          FROM jsonb_to_recordset($3::jsonb) AS entry
            (id uuid,source text,"upstreamId" text,name text,descriptions jsonb)
          ON CONFLICT(provider_id,source,upstream_id) DO UPDATE
            SET name=EXCLUDED.name,descriptions=EXCLUDED.descriptions,present=true,
              updated_at=clock_timestamp() WHERE NOT v.manual`,
          [
            providerId,
            owner,
            JSON.stringify(voices.map((voice) => ({ ...voice, id: createId() }))),
          ],
        );
      });
    },
    async upsertManual(
      owner: string,
      providerId: string,
      input: Pick<CatalogVoice, 'upstreamId' | 'name'>,
    ) {
      return mutate(owner, providerId, null, async (write) => {
        const { rows } = await write<{ id: string }>(
          `INSERT INTO mio_custom_provider_voices AS v
            (id,provider_id,owner_id,source,upstream_id,name,manual)
          VALUES($1,$2,$3,'system',$4,$5,true)
          ON CONFLICT(provider_id,source,upstream_id) DO UPDATE
            SET name=EXCLUDED.name,manual=true,present=true,updated_at=clock_timestamp()
          RETURNING v.id`,
          [createId(), providerId, owner, input.upstreamId, input.name],
        );
        return rows[0]!.id;
      });
    },
    async deleteManual(owner: string, id: string) {
      const { rowCount } = await query(
        'DELETE FROM mio_custom_provider_voices WHERE owner_id=$1 AND id=$2 AND manual',
        [owner, id],
      );
      if (!rowCount) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
    },
  };
}
