# THECAST-AI OpenCode 서버

서버는 OpenCode와 별도의 SSO 게이트웨이를 통해 동작한다. API 키는 배포 환경의 비공개 설정에 보관하며 저장소에 넣지 않는다.

`OPENAI_API_KEY`와 `OPENAI_API_KEY_2`가 모두 설정되면 첫 번째 키를 우선 사용한다. OpenAI가 응답 시작 전에 `insufficient_quota`를 반환한 경우 두 번째 키로 같은 요청을 한 번 시도하고, 다음 요청에서는 첫 번째 키부터 확인한다. 네트워크 오류, 일시적인 속도 제한 및 응답 시작 후 오류는 재전송하지 않는다. 두 키가 같은 조직이나 프로젝트의 한도를 공유할 수 있다.

기본 유료 모델은 `gpt-6-luna`이며, `THECAST_OPENAI_MODEL` 설정은 기본값을 덮어쓴다. 기존 라우터는 복잡한 설계 요청에 상위 모델을 선택할 수 있다. Ollama 선택 및 서버 작업 폴더 권한은 기존 설정을 따른다.

검증: `npm --prefix server ci` 후 `npm --prefix server test`. 배포 전에 운영 서버의 실행본과 설정, 진행 중인 작업을 확인하고 백업한다. `node_modules`, API 키, 사용자 데이터, 로그, 운영 설정은 저장소에 포함하지 않는다.
