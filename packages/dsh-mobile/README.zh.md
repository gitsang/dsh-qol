# @gitsang/dsh-mobile

DSH Web UI 的极简移动端适配。只做两件事：

1. **悬浮抽屉** — 触屏设备且视口 < 1024px（宿主自己的侧边栏自动收起断点）时，
   展开的左侧边栏 / 右侧面板改为悬浮在会话上方，不再挤压会话区。完全复用
   原生侧边栏组件、开关、宽度与滑动动画；点遮罩即通过宿主自己的动作收起
   抽屉。桌面端（鼠标指针）完全无感。
2. **大 JSON 透明压缩** — Node 半边 patch `http.ServerResponse.prototype`，
   ≥ 4 KiB 的 JSON 响应按 `Accept-Encoding` 走 brotli（quality 5）或
   gzip（level 6）。长会话 history 缩小一个数量级，浏览器透明解压；SSE、
   二进制、小响应与已编码响应原样放行。插件卸载时还原 patch。

## 安装

随 `@gitsang/dsh-qol` bundle 一起安装（行 id `mobile`），或单独安装：

```sh
dsh plugin --profile web add @gitsang/dsh-mobile
```

## 测试

```sh
node --test test/*.test.mjs
```

## License

MIT