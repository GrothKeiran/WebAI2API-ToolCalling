FROM --platform=$BUILDPLATFORM node:22-bookworm AS webui-builder

WORKDIR /webui
COPY webui/package.json webui/pnpm-lock.yaml webui/.npmrc webui/pnpm-workspace.yaml ./
RUN npm install -g pnpm@10 && pnpm install --frozen-lockfile
COPY webui/ ./
RUN pnpm run build

FROM node:22-bookworm

WORKDIR /app

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=true

# 1. 安装系统依赖
RUN apt-get update && apt-get install -y \
    xvfb \
    x11vnc \
    libasound2 \
    libatk-bridge2.0-0 \
    libgtk-3-0 \
    libnss3 \
    libx11-xcb1 \
    libxss1 \
    libxtst6 \
    libgbm1 \
    libdbus-glib-1-2 \
    python3 \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# 2. 复制依赖文件、脚本和补丁目录，然后安装
COPY package.json pnpm-lock.yaml ./
COPY scripts/ ./scripts/
COPY patches/ ./patches/
RUN npm install -g pnpm@10 && pnpm install --frozen-lockfile

# 3. 复制源码、覆盖最新构建的 WebUI 静态产物并初始化
COPY . .
COPY --from=webui-builder /webui/dist ./webui/dist
RUN npm run init

EXPOSE 3000 5900

# 4. 启动服务（配置文件会自动从 config.example.yaml 复制到 data/config.yaml）
CMD ["npm", "start", "--", "-xvfb", "-vnc"]