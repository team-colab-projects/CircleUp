const gateway = new URL(process.env.NEXT_PUBLIC_GRPC_URL || 'http://localhost:3000');

export default {
  async rewrites() {
    return [
      {
        source: '/api/v1/album-storage/:object*',
        destination: new URL('/api/v1/album-storage/:object*', gateway).href,
      },
      {
        source: '/api/v1/gifs/:path*',
        destination: new URL('/api/v1/gifs/:path*', gateway).href,
      },
    ];
  },
};
