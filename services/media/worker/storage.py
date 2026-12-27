"""Private S3 bucket. Validated images are re-encoded; videos are magic-byte checked and stored."""
import json, os, sys
from io import BytesIO
from urllib.parse import urlsplit
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 25000000
STATIC_IMAGES = {'image/jpeg', 'image/png', 'image/webp'}

def render(raw, mime):
    with Image.open(BytesIO(raw), formats=['JPEG', 'PNG', 'WEBP']) as image:
        if Image.MIME[image.format] != mime or image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError('Invalid photo')
        photo = ImageOps.exif_transpose(image).convert('RGB')
        photo.info.clear()
        for width in (4096, 384):
            photo.thumbnail((width, width))
            buffer = BytesIO()
            photo.save(buffer, format='JPEG', quality=85)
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

def run(req):
    import boto3
    from botocore.config import Config
    bucket = os.environ['MEDIA_BUCKET']
    key, op = req['key'], req['op']
    params = dict(Bucket=bucket, Key=key)
    internal_endpoint = os.getenv('S3_ENDPOINT') or None
    gateway = os.getenv('MEDIA_GATEWAY_URL')
    public_endpoint = internal_endpoint if gateway else os.getenv('S3_PUBLIC_ENDPOINT') or internal_endpoint
    endpoint = public_endpoint if op in ('put', 'get', 'get_many') else internal_endpoint
    s3 = boto3.client(
        's3',
        endpoint_url=endpoint,
        config=Config(
            s3={'addressing_style': 'path'} if endpoint else {},
            request_checksum_calculation='when_required',
            signature_version='s3v4',
            retries={'max_attempts': 2},
        ),
    )
    if op == 'put':
        params.update(ContentType=req['mime'], ContentLength=req['size'])
        url = s3.generate_presigned_url('put_object', Params=params, ExpiresIn=600)
        return through_gateway(url, gateway, key)
    if op in ('get', 'get_many'):
        def download_url(object_key):
            url = s3.generate_presigned_url(
                'get_object', Params=dict(Bucket=bucket, Key=object_key), ExpiresIn=180,
            )
            return through_gateway(url, gateway, object_key)
        if op == 'get':
            return download_url(key)
        return [download_url(object_key) for object_key in req['keys']]
    if op == 'delete':
        for suffix in ('', '.thumb'):
            s3.delete_object(Bucket=bucket, Key=key + suffix)
        return True
    obj = s3.get_object(**params)
    if obj['ContentLength'] != req['size'] or obj['ContentType'] != req['mime']:
        raise ValueError('Unexpected upload')
    raw = obj['Body'].read(req['size'] + 1)
    if len(raw) > req['size']:
        raise ValueError('Unexpected upload')
    mime = req['mime']
    if mime in STATIC_IMAGES:
        full, thumb = render(raw, mime)
        for suffix, body in [('', full), ('.thumb', thumb)]:
            s3.put_object(Bucket=bucket, Key=req['target'] + suffix, Body=body, ContentType='image/jpeg')
        return len(full) + len(thumb)
    validate_passthrough(raw, mime)
    s3.put_object(Bucket=bucket, Key=req['target'], Body=raw, ContentType=mime)
    return len(raw)

def through_gateway(url, gateway, key):
    if not gateway:
        return url
    return gateway.rstrip('/') + '/api/v1/album-storage/' + key + '?' + urlsplit(url).query

if __name__ == '__main__':
    print(json.dumps(run(json.loads(sys.argv[1]))))
