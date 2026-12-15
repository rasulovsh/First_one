// Хранилище записей: S3-совместимое облако (Cloudflare R2, AWS S3, Yandex Object Storage, ...)
// или локальная папка ./data, если облако не настроено (удобно для теста).
import fs from "node:fs/promises";
import path from "node:path";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";

const useS3 = Boolean(process.env.S3_BUCKET);
const DATA_DIR = path.resolve(process.env.DATA_DIR || "data");

const s3 = useS3
  ? new S3Client({
      region: process.env.S3_REGION || "auto",
      endpoint: process.env.S3_ENDPOINT || undefined,
      forcePathStyle: Boolean(process.env.S3_ENDPOINT),
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
      },
    })
  : null;

export const storageKind = useS3 ? `S3 (${process.env.S3_BUCKET})` : `локальная папка ${DATA_DIR}`;

export async function putObject(key, body, contentType) {
  if (useS3) {
    await s3.send(
      new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key, Body: body, ContentType: contentType })
    );
    return;
  }
  const file = path.join(DATA_DIR, key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Пишем во временный файл и переименовываем — чтобы никто не прочитал файл наполовину.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, body);
  await fs.rename(tmp, file);
}

export async function getObject(key) {
  if (useS3) {
    const res = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
    return Buffer.from(await res.Body.transformToByteArray());
  }
  return fs.readFile(path.join(DATA_DIR, key));
}

export async function listKeys(prefix) {
  if (useS3) {
    const keys = [];
    let token;
    do {
      const res = await s3.send(
        new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, Prefix: prefix, ContinuationToken: token })
      );
      for (const o of res.Contents || []) keys.push(o.Key);
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }
  try {
    const names = await fs.readdir(path.join(DATA_DIR, prefix));
    return names.filter((n) => !n.endsWith(".tmp")).map((n) => path.posix.join(prefix, n));
  } catch {
    return [];
  }
}

export async function putJson(key, obj) {
  await putObject(key, Buffer.from(JSON.stringify(obj, null, 2)), "application/json");
}

export async function getJson(key) {
  return JSON.parse((await getObject(key)).toString("utf8"));
}
