# GomVideo

Tải video hàng loạt từ YouTube, TikTok, Douyin, Facebook, Instagram, Bilibili, Xiaohongshu, X và hơn 1.800 trang khác. Có link là dán vào, thế thôi.

Giao diện web chạy ngay trên máy bạn (`http://127.0.0.1:8686`), lõi tải là [yt-dlp](https://github.com/yt-dlp/yt-dlp).

## Cách dùng (Windows)

1. Tải mã về: nút **Code → Download ZIP** trên GitHub, rồi giải nén. Hoặc `git clone`.
2. Bấm đúp **`start.bat`**.
   - Lần đầu, app tự tải Deno, yt-dlp và ffmpeg (nếu máy chưa có) vào thư mục `bin\`. Không cần quyền admin, không cần cài Python hay Node.
   - Những lần sau, app tự cập nhật yt-dlp rồi mở trình duyệt.
3. Dán link vào ô, chọn chất lượng, bấm **Thêm vào hàng chờ**.

Video được lưu vào `Downloads\GomVideo\<nền tảng>\`. Có thể đổi trong **Cài đặt**.

## Tính năng

- Dán nhiều link một lúc, mỗi dòng một link. Dán được cả đoạn chia sẻ của Douyin hay Xiaohongshu, app tự lọc ra link.
- Hàng chờ tải song song, có thanh tiến độ, tốc độ, thời gian còn lại, nút dừng và thử lại.
- **Luôn giữ chất lượng gốc**: lấy bản cao nhất nền tảng cung cấp (độ phân giải, fps, bitrate cao nhất) và không bao giờ nén lại. Ghép hình với tiếng và đóng gói MP4 chỉ là sao chép luồng dữ liệu (`ffmpeg -c copy`).
- **Âm thanh gốc**: tách nguyên luồng âm thanh (AAC/Opus…), không chuyển đổi sang MP3.
- Mỗi file tải xong hiện thông số thật đọc bằng ffprobe: độ phân giải, fps, codec, bitrate, dung lượng.
- Giới hạn băng thông và thông báo Windows khi tải xong (trong Cài đặt).
- **Tự bắt link từ clipboard** (Chrome/Edge): sao chép link ở đâu cũng được, quay lại tab là link tự vào hàng chờ. Hoặc nhấn `Ctrl+V` ở bất kỳ đâu trên trang.
- Đăng nhập bằng cookie trình duyệt hoặc file `cookies.txt`, để tải video riêng tư hoặc giới hạn tuổi. App không bao giờ hỏi mật khẩu.
- Bỏ qua video đã tải trước đây.
- Tắt app giữa chừng, lần mở sau app tải tiếp phần còn dở.
- Giao diện sáng/tối.

## Đã kiểm tra

| Nền tảng | Bản gốc lấy được | Ghi chú |
|---|---|---|
| YouTube | Độ phân giải/fps/bitrate cao nhất (4K60 VP9/AV1 nếu có) | |
| TikTok | Bản không logo bitrate cao nhất | Một số video bị chặn theo khu vực |
| Douyin | File gốc người đăng (vd 1080p 8,3 Mbps thay vì 1,4 Mbps) | Không logo, không cần cookie. Nhận cả link `jingxuan?modal_id=…` |
| Facebook | Bản DASH cao nhất | Video riêng tư cần cookie |
| Instagram | Bản DASH cao nhất | Reels, bài có nhiều video |
| Bilibili | Mức cao nhất tài khoản được xem | 1080P 高码率 trở lên cần tài khoản hội viên + cookie |
| Xiaohongshu | File gốc (vd 1080p60 H.265 14,8 Mbps thay vì 720p 4,4 Mbps) | Dán link chia sẻ có `xsec_token`, kể cả `rednote.com` |

Không nền tảng nào cho tải đúng file người đăng đã tải lên, vì họ đều nén lại khi phát. "Bản gốc" ở đây là bản tốt nhất mà nền tảng còn giữ, và GomVideo không làm giảm thêm chút nào.

Âm thanh gốc được lưu riêng trong thư mục con `Audio`, nên tải cả video lẫn âm thanh của cùng một clip không đè lên nhau.

## Khi gặp lỗi

| Lỗi | Cách xử lý |
|---|---|
| Một trang bỗng dưng không tải được | **Cài đặt → Cập nhật ngay**. Các nền tảng hay đổi cách chặn tải. |
| "Sign in to confirm you're not a bot" (YouTube) | Bật cookie trong Cài đặt. |
| Không đọc được cookie Chrome/Edge | Chrome/Edge bản mới khoá cookie. Dùng Firefox (app đọc được cả khi Firefox đang mở), hoặc cài tiện ích *Get cookies.txt LOCALLY* để xuất file rồi nạp vào Cài đặt. |
| Instagram, Xiaohongshu đòi đăng nhập | Đăng nhập trang đó trên Firefox, rồi bật cookie trong Cài đặt. |
| "Resolving timed out" | App tự bật *Chế độ mạng tương thích* và tải lại. |

## Cấu trúc

```
start.bat          bấm đúp để chạy
server.ts          server cục bộ: hàng chờ, gọi yt-dlp
static/index.html  giao diện web
scripts/setup.ps1  tải và cập nhật Deno, yt-dlp, ffmpeg vào bin\
bin/               công cụ (tự tải, không đưa lên GitHub)
data/              cài đặt, lịch sử, cookie (không đưa lên GitHub)
```

Server chỉ nhận kết nối từ chính máy bạn (127.0.0.1) và từ chối mọi yêu cầu do trang web khác gửi lén.

## Lưu ý

Chỉ tải nội dung bạn có quyền sử dụng, và tôn trọng bản quyền cũng như điều khoản của từng nền tảng.
