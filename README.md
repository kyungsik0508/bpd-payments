# 입금 요청

회계 시트의 "입금 요청" 탭을 보여주고, 확인과 입금 완료를 기록하는 페이지.
데이터와 비밀번호는 이 저장소에 없다. 목록은 시트에 붙은 Apps Script가 비밀번호를 확인한 뒤에만 내준다.

- `index.html`: 화면
- `config.js`: Apps Script 웹 앱 주소
- `apps-script/Code.gs`: 시트에 붙이는 연결 코드의 원본. 비밀번호는 시트의 Apps Script 편집기에서만 바꾸고, 여기에는 넣지 않는다.
