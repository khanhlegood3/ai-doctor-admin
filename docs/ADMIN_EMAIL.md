# Cấu hình email Super Admin

## Vercel

Biến **`ADMIN_EMAIL`** là biến **server-only**, chứa **một địa chỉ email Google**.
Không tạo `VITE_ADMIN_EMAIL`: biến `VITE_*` bị nhúng vào JavaScript công khai.
Không có email mặc định/fallback trong ứng dụng. Để trống hoặc cấu hình sai thì
không tài khoản nào được xác nhận là Super Admin.

Biến `ADMIN_EMAIL` đã được tạo với **giá trị trống**, loại **Encrypted**, cho cả
Production, Preview, Development trên hai project liên kết repository này:

- [hienmaunhanvan — Environment Variables](https://vercel.com/khanhlegood3/hienmaunhanvan/settings/environment-variables)
- [blooddonation — Environment Variables](https://vercel.com/khanhlegood3/blooddonation/settings/environment-variables)

Trong từng project cần dùng:

1. Mở Settings → Environment Variables → chỉnh `ADMIN_EMAIL`.
2. Tự nhập email Google mong muốn (không dấu ngoặc kép; chỉ một email).
   Có thể chọn giá trị khác nhau cho Production/Preview/Development.
3. Save, rồi **Redeploy sau khi source thay đổi này được triển khai**.
4. Đăng nhập bằng Google với email đó. Các tài khoản khác vẫn là tài khoản thường.

Thay đổi biến không sửa deployment cũ. Không commit `.env.local` hay giá trị email.
Bản thay đổi này không tự merge hoặc tự redeploy production.

## Hành vi ứng dụng

- `api/user-profile` đối chiếu `ADMIN_EMAIL` sau khi xác minh Google access token
  ở server (đúng OAuth audience, subject, còn hạn, email đã được Google xác minh).
  Response chỉ trả `isAdmin`, không trả email cấu hình.
- Khi khôi phục phiên, ứng dụng kiểm tra lại qua POST `checkAdminAccess` bằng UID
  và secret sở hữu thiết bị đã được đăng ký khi liên kết Google. Server yêu cầu
  hồ sơ có Google subject và email Google đã lưu khớp cấu hình hiện tại.
- Không tin `role: admin`/`isAdmin` lưu cũ trong localStorage. Nếu kiểm tra lỗi,
  offline hoặc biến trống thì vẫn khôi phục tài khoản thường, không cấp admin.
- Đăng nhập email/password hoặc luồng Apple demo không tự cấp Super Admin.
  Muốn quyền admin phải dùng Google đã xác thực (hoặc khôi phục liên kết Google
  trên thiết bị có secret hợp lệ).
- Nút đăng nhập admin dùng luồng Google thông thường, không chứa email/hint cố định.
- Email cá nhân admin đã được bỏ khỏi source hiện tại, tài liệu ví dụ và HTML
  demo cũ. Demo v3 không còn danh sách email cấp admin; demo v2 chỉ còn email
  giả `demo@example.com`. Các HTML demo cũ không phải hệ thống xác thực production.
- Lịch sử Git và deployment cũ vẫn có thể chứa email cũ; không rewrite lịch sử
  hoặc xóa deployment trong tác vụ này. Email hotline công khai không liên quan
  đến phân quyền được giữ nguyên.

## Local và kiểm thử

Đặt `ADMIN_EMAIL` trong môi trường server / `.env.local` (xem `.env.example`).
`npm run dev` chỉ chạy Vite và các proxy/middleware sẵn có; để kiểm thử serverless
`/api/user-profile` cần môi trường Vercel hoặc Vercel Dev có MongoDB cấu hình sẵn.
Không đưa biến này vào `define`, `envPrefix` hoặc mã frontend của Vite.

```sh
node --test tests/admin-access.test.js tests/auth-flow.test.js
node --test tests/*.test.js
npm run build:main
npm run build:subapps
```

## Giới hạn bảo mật hiện hữu

Đây là cấu hình và kiểm tra Super Admin cho UI, **không phải thay thế toàn bộ
backend authorization**. Dữ liệu role/sub-admin/VIP khác vẫn theo kiến trúc
localStorage hiện có; người kiểm soát trình duyệt có thể sửa UI cục bộ.
Mọi thao tác nhạy cảm trên server vẫn phải xác thực quyền ở server (các thao tác
phê duyệt API hiện dùng `ADMIN_API_SECRET` riêng, không đổi trong tác vụ này).
Không dùng `isAdmin` do client gửi để cấp quyền API. Secret sở hữu thiết bị là
bearer credential: không chia sẻ và tránh mất localStorage/XSS. Nếu secret không
còn, đăng nhập Google lại để đăng ký lại thiết bị.
