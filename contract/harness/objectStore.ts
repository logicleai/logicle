import { startUpstream, type UpstreamReply, type UpstreamRequest } from './upstream'

/** Undoes the `aws-chunked` encoding that SDKs use to send a checksum after the body. */
const decodeChunks = (bytes: Buffer) => {
  const chunks: Buffer[] = []
  for (let offset = 0; ; ) {
    const end = bytes.indexOf('\r\n', offset)
    const size = Number.parseInt(bytes.toString('latin1', offset, end), 16)
    if (!size) return Buffer.concat(chunks)
    chunks.push(bytes.subarray(end + 2, end + 2 + size))
    offset = end + 2 + size + 2
  }
}

const bodyOf = ({ headers, bytes }: UpstreamRequest) =>
  String(headers['content-encoding']).includes('aws-chunked') ? decodeChunks(bytes) : bytes

const xml = (body: string, status = 200): UpstreamReply => ({
  status,
  headers: { 'content-type': 'application/xml' },
  body: `<?xml version="1.0" encoding="UTF-8"?>${body}`,
})

/** The part of the S3 API that stores, reads and deletes one object. */
export const startObjectStore = async (bucket: string) => {
  const objects = new Map<string, Buffer>()
  const uploads = new Map<string, Map<number, Buffer>>()

  const respond = (request: UpstreamRequest): UpstreamReply => {
    const url = new URL(request.path, 'http://s3')
    const key = decodeURIComponent(url.pathname)
    if (!key.startsWith(`/${bucket}/`)) return xml('<Error><Code>NoSuchBucket</Code></Error>', 404)
    const uploadId = url.searchParams.get('uploadId')
    switch (request.method) {
      case 'POST': {
        if (!uploadId) {
          const id = `upload-${uploads.size + 1}`
          uploads.set(id, new Map())
          const result = `<Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId>`
          return xml(`<InitiateMultipartUploadResult>${result}</InitiateMultipartUploadResult>`)
        }
        const parts = [...(uploads.get(uploadId) ?? [])].sort(([a], [b]) => a - b)
        objects.set(key, Buffer.concat(parts.map(([, part]) => part)))
        return xml(
          '<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>'
        )
      }
      case 'PUT':
        if (uploadId) {
          uploads.get(uploadId)?.set(Number(url.searchParams.get('partNumber')), bodyOf(request))
        } else objects.set(key, bodyOf(request))
        return { headers: { etag: '"e"' } }
      case 'DELETE':
        objects.delete(key)
        return { status: 204 }
      default: {
        const content = objects.get(key)
        if (!content) return xml('<Error><Code>NoSuchKey</Code></Error>', 404)
        const range = /^bytes=(\d+)-(\d*)$/.exec(String(request.headers.range))
        const headers = { 'content-type': 'application/octet-stream' }
        if (!range) return { headers, body: content }
        const start = Number(range[1])
        const end = range[2] ? Math.min(Number(range[2]), content.length - 1) : content.length - 1
        return {
          status: 206,
          headers: { ...headers, 'content-range': `bytes ${start}-${end}/${content.length}` },
          body: content.subarray(start, end + 1),
        }
      }
    }
  }

  const server = await startUpstream(respond)
  return { ...server, objects }
}
