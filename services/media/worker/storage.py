"""Private S3 bucket. Validated images are re-encoded; videos are magic-byte checked and stored."""
import json, os, sys, time
from functools import lru_cache
from io import BytesIO
from urllib.parse import urlsplit
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 55000000
STATIC_IMAGES = {'image/jpeg', 'image/png', 'image/webp'}

def render(raw, mime):
    with Image.open(BytesIO(raw), formats=['JPEG', 'PNG', 'WEBP']) as image:
        if Image.MIME[image.format] != mime or image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('Invalid photo')
        photo = ImageOps.exif_transpose(image).convert('RGB')
        photo.info.clear()
        for width in (1440, 320):
            scaled = photo.copy()
            scaled.thumbnail((width, width))
            buffer = BytesIO()
            scaled.save(buffer, format='WEBP', quality=82 if width == 1440 else 76)
            yield buffer.getvalue()

def validate_passthrough(raw, mime):
    if mime in ('video/mp4', 'video/quicktime'):
        if len(raw) < 12 or raw[4:8] != b'ftyp':
            raise ValueError('Invalid video')
    elif mime == 'video/webm':
        if not raw.startswith(b'\x1a\x45\xdf\xa3'):
            raise ValueError('Invalid video')
    else:
        raise ValueError('Unsupported media type')

@lru_cache(maxsize=4)
def storage_client(endpoint):
    import boto3
    from botocore.config import Config
    return boto3.client('s3', endpoint_url=endpoint, config=Config(
        s3={'addressing_style': 'path'} if endpoint else {},
        request_checksum_calculation='when_required', signature_version='s3v4', retries={'max_attempts': 2},
    ))

@lru_cache(maxsize=4096)
def signed_download(endpoint, bucket, gateway, object_key, window):
    url = storage_client(endpoint).generate_presigned_url('get_object', Params=dict(Bucket=bucket, Key=object_key), ExpiresIn=600)
    return through_gateway(url, gateway, object_key)

def run(req):
    bucket = os.environ['MEDIA_BUCKET']
    key, op = req['key'], req['op']
    params = dict(Bucket=bucket, Key=key)
    internal_endpoint = os.getenv('S3_ENDPOINT') or None
    gateway = os.getenv('MEDIA_GATEWAY_URL')
    public_endpoint = os.getenv('S3_PUBLIC_ENDPOINT') or internal_endpoint
    direct = op == 'put' and bool(os.getenv('S3_PUBLIC_ENDPOINT'))
    if direct: gateway = None
    endpoint = (internal_endpoint if gateway else public_endpoint) if op in ('put', 'get', 'get_many') else internal_endpoint
    s3 = storage_client(endpoint)
    if op == 'put':
        params.update(ContentType=req['mime'], ContentLength=req['size'])
        url = s3.generate_presigned_url('put_object', Params=params, ExpiresIn=600)
        return through_gateway(url, gateway, key)
    if op in ('get', 'get_many'):
        def download_url(object_key):
            return signed_download(endpoint, bucket, gateway, object_key, int(time.time() // 120))
        if op == 'get':
            return download_url(key)
        return [download_url(object_key) for object_key in req['keys']]
    if op == 'delete':
        for suffix in ('', '.thumb', '.thumb.webp', '.preview.webp'):
            s3.delete_object(Bucket=bucket, Key=key + suffix)
        return True
    obj = s3.get_object(**params)
    if op == 'variants':
        raw = obj['Body'].read(10 * 1024 * 1024 + 1)
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError('Invalid photo')
        preview, thumb = render(raw, obj['ContentType'])
        for suffix, body in [('.preview.webp', preview), ('.thumb.webp', thumb)]:
            s3.put_object(Bucket=bucket, Key=key + suffix, Body=body, ContentType='image/webp', CacheControl='private, max-age=120')
        return len(preview) + len(thumb)
    if obj['ContentLength'] != req['size'] or obj['ContentType'] != req['mime']:
        raise ValueError('Unexpected upload')
    raw = obj['Body'].read(req['size'] + 1)
    if len(raw) != req['size']:
        raise ValueError('Unexpected upload')
    mime = req['mime']
    if mime in STATIC_IMAGES:
        with Image.open(BytesIO(raw), formats=['JPEG', 'PNG', 'WEBP']) as image:
            if Image.MIME[image.format] != mime or image.width * image.height > Image.MAX_IMAGE_PIXELS:
                raise ValueError('Invalid photo')
            image.load()
    else:
        validate_passthrough(raw, mime)
    s3.put_object(Bucket=bucket, Key=req['target'], Body=raw, ContentType=mime, CacheControl='private, max-age=120')
    return len(raw)

def through_gateway(url, gateway, key):
    if not gateway:
        return url
    return gateway.rstrip('/') + '/api/v1/album-storage/' + key + '?' + urlsplit(url).query

if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--serve':
        for line in sys.stdin:
            req = {}
            try:
                req = json.loads(line)
                print(json.dumps({'id': req['id'], 'value': run(req)}), flush=True)
            except Exception as error:
                print(json.dumps({'id': req.get('id'), 'error': type(error).__name__}), flush=True)
    else:
        print(json.dumps(run(json.loads(sys.argv[1]))))
